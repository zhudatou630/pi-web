import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, createAgentSessionFromServices, createAgentSessionServices, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";
import { existsSync } from "node:fs";

// Keep SDK defaults, credentials and session storage in a disposable home.
const testRoot = await mkdtemp(join(tmpdir(), "pi-web-rpc-integration-"));
const savedEnv = Object.fromEntries(["HOME", "PI_CODING_AGENT_DIR", "PI_OFFLINE"].map((key) => [key, process.env[key]]));
Object.assign(process.env, { HOME: testRoot, PI_CODING_AGENT_DIR: testRoot, PI_OFFLINE: "1" });
test.after(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// Deferred model recovery and startup dialogs
{
  const { AgentSessionWrapper, startRpcSession, setRpcSessionTools } = await createJiti(import.meta.url).import("./rpc-manager.ts");

  const LATE_EXTENSION = `import { fauxProvider } from ${JSON.stringify(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai")))};
export default function (pi) {
  pi.on("session_start", () => {
    const faux = fauxProvider({ provider: "late", models: [{ id: "model", reasoning: true }, { id: "plain", reasoning: false }] });
    pi.registerProvider(faux.provider);
  });
}
`;

  async function setup(t, overrides = {}, extension = LATE_EXTENSION) {
    const dir = await mkdtemp(join(testRoot, "agent-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    await mkdir(join(dir, "extensions"));
    await writeFile(join(dir, "extensions", "late.ts"), extension);
    const settings = { defaultProvider: "late", defaultModel: "model", ...overrides };
    const settingsPath = join(dir, "settings.json");
    const originalSettings = JSON.stringify(settings);
    await writeFile(settingsPath, originalSettings);
    const fallback = fauxProvider({ provider: "stand-in", models: [{ id: "plain" }, { id: "think", reasoning: true }] });
    const originalCreate = ModelRuntime.create;
    ModelRuntime.create = async (...args) => {
      const runtime = await originalCreate.apply(ModelRuntime, args);
      runtime.registerNativeProvider(fallback.provider);
      return runtime;
    };
    const sessions = [];
    t.after(async () => {
      const registered = [...(globalThis.__piSessions?.values() ?? [])].filter((session) => session.cwd === dir);
      for (const session of new Set([...sessions, ...registered])) await session.shutdown();
      ModelRuntime.create = originalCreate;
    });
    const start = async (options = {}, manager, allowBlocked = false) => {
      const result = await startRpcSession(manager?.getSessionId() ?? `__new__${randomUUID()}`, manager?.getSessionFile() ?? "", dir, options);
      sessions.push(result.session);
      assert.deepEqual(result.session.inner.resourceLoader.getExtensions().errors, []);
      if (!allowBlocked && options.toolNames?.length !== 0) assert.ok(result.session.inner.modelRuntime.getModel("late", "model"), "late provider registered");
      return result.session.inner;
    };
    const unchanged = async () => assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
    return { dir, start, unchanged, settingsPath };
  }

  function modelRef(inner) { return `${inner.model?.provider}/${inner.model?.id}`; }
  function modelChanges(inner) {
    return inner.sessionManager.getEntries().filter((entry) => entry.type === "model_change").map((entry) => `${entry.provider}/${entry.modelId}`);
  }

  for (const enabledModels of [undefined, ["stand-in/plain", "late/*"]]) {
    test(`session_start restores an implicit default, scoped=${Boolean(enabledModels)} (#1240)`, async (t) => {
      const { start, unchanged } = await setup(t, { enabledModels, defaultThinkingLevel: "high" });
      const inner = await start();
      assert.equal(modelRef(inner), "late/model");
      assert.equal(inner.thinkingLevel, "high");
      assert.deepEqual(modelChanges(inner), ["stand-in/plain", "late/model"]);
      const notices = [];
      const wrapper = globalThis.__piSessions.get(inner.sessionId);
      wrapper.onEvent((event) => { if (event.method === "notify") notices.push(event); })();
      assert.deepEqual(notices, [], "successful late model recovery must not report a fallback");
      await unchanged();
    });
  }

  for (const [name, settings, model, thinking, changes] of [
    ["a deferred default starts at medium rather than inheriting its non-thinking stand-in", {}, "late/model", "medium"],
    ["a deferred default uses pi's per-model thinking override before the global default",
      { defaultThinkingLevel: "low", modelThinkingLevels: { "late/model": "high" } }, undefined, "high"],
    ["implicit thinking is clamped to the late default without rewriting the global level",
      { defaultModel: "plain", defaultThinkingLevel: "high" }, "late/plain", "off"],
    ["a late default excluded by enabledModels leaves the implicit fallback and settings alone",
      { enabledModels: ["stand-in/*:low"] }, "stand-in/plain", undefined, ["stand-in/plain"]],
    ["a still-unavailable settings default keeps its fallback without persisting it",
      { defaultModel: "missing" }, "stand-in/plain", undefined, ["stand-in/plain"]],
  ]) {
    test(name, async (t) => {
      const { start, unchanged } = await setup(t, settings);
      const inner = await start();
      if (model) assert.equal(modelRef(inner), model);
      if (thinking) assert.equal(inner.thinkingLevel, thinking);
      if (changes) assert.deepEqual(modelChanges(inner), changes);
      await unchanged();
    });
  }

  test("a deferred default gets its scope pin, not the stand-in pin or global default", async (t) => {
    const { start, unchanged } = await setup(t, { enabledModels: ["stand-in/think:low", "late/*:high"], defaultThinkingLevel: "minimal", });
    const inner = await start();
    assert.equal(modelRef(inner), "late/model");
    assert.equal(inner.thinkingLevel, "high");
    assert.deepEqual(inner.scopedModels.map(({ model }) => `${model.provider}/${model.id}`), ["stand-in/think", "late/model", "late/plain"]);
    await unchanged();
  });

  for (const [defaultModel, requested, expected] of [["model", "xhigh", "high"], ["plain", "high", "off"]]) {
    test(`deferred ${defaultModel} clamps requested ${requested} thinking to ${expected}`, async (t) => {
      const { start, settingsPath } = await setup(t, { defaultModel, defaultThinkingLevel: "low", enabledModels: ["stand-in/plain", "late/*:minimal"] });
      const inner = await start({ thinkingLevel: requested });
      assert.equal(modelRef(inner), `late/${defaultModel}`);
      assert.equal(inner.thinkingLevel, expected);
      const saved = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(saved.defaultProvider, "late");
      assert.equal(saved.defaultModel, defaultModel);
      assert.equal(saved.defaultThinkingLevel, "low", "the global default stays as configured");
      assert.deepEqual(saved.modelThinkingLevels, defaultModel === "plain" ? undefined : { [`late/${defaultModel}`]: expected });
    });
  }

  test("an explicit supported thinking level survives the deferred switch and persists only afterward", async (t) => {
    const { start, settingsPath } = await setup(t, { defaultThinkingLevel: "low" });
    const inner = await start({ thinkingLevel: "high" });
    assert.equal(inner.thinkingLevel, "high");
    const saved = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(saved.defaultThinkingLevel, "low");
    assert.deepEqual(saved.modelThinkingLevels, { [modelRef(inner)]: "high" });
  });

  test("scope patterns that only match late models are resolved again after binding", async (t) => {
    const { start, unchanged } = await setup(t, { enabledModels: ["late/model:high"] });
    const inner = await start();
    assert.equal(modelRef(inner), "late/model");
    assert.equal(inner.thinkingLevel, "high");
    assert.deepEqual(inner.scopedModels.map(({ model }) => model.provider), ["late"]);
    await unchanged();
  });

  for (const defaults of [{ defaultProvider: "stand-in", defaultModel: "plain" }, { defaultProvider: "late", defaultModel: "plain" }]) {
    test(`an excluded ${defaults.defaultProvider} default yields to a model registered late in scope`, async (t) => {
      const { start, unchanged } = await setup(t, { ...defaults, enabledModels: ["late/model:high"] });
      const inner = await start();
      assert.equal(modelRef(inner), "late/model");
      assert.equal(inner.thinkingLevel, "high");
      assert.deepEqual(inner.scopedModels.map(({ model }) => `${model.provider}/${model.id}`), ["late/model"]);
      await unchanged();
    });
  }

  test("a late default authentication failure keeps the stand-in and does not persist it", async (t) => {
    const { start, unchanged } = await setup(t);
    const originalCheck = ModelRuntime.prototype.checkAuth;
    t.mock.method(ModelRuntime.prototype, "checkAuth", function (provider, ...args) {
      if (provider === "late") throw new Error("test auth failure");
      return originalCheck.call(this, provider, ...args);
    });
    const errors = t.mock.method(console, "error", () => {});
    const inner = await start();
    assert.equal(modelRef(inner), "stand-in/plain");
    assert.match(errors.mock.calls[0].arguments.join(" "), /could not restore startup model:.*test auth failure/);
    await unchanged();
  });

  test("a default selected by session_start is not set a second time", async (t) => {
    const { dir, start, unchanged } = await setup(t);
    await writeFile(join(dir, "extensions", "late.ts"), LATE_EXTENSION
      .replace('pi.on("session_start", () => {', 'pi.on("session_start", async (_event, ctx) => {')
      .replace("pi.registerProvider(faux.provider);", `pi.registerProvider(faux.provider);
      await ctx.modelRegistry.refresh({ allowNetwork: false });
      await pi.setModel(faux.getModel("model"));`));
    const inner = await start();
    assert.equal(modelRef(inner), "late/model");
    assert.equal(inner.thinkingLevel, "medium");
    assert.deepEqual(modelChanges(inner), ["stand-in/plain", "late/model"]);
    await unchanged();
  });

  test("explicit late-provider models retain eager validation and do not save a fallback", async (t) => {
    const { start, unchanged } = await setup(t);
    await assert.rejects(start({ initialModel: { provider: "late", modelId: "model" } }), /Model is not available: late\/model/);
    await unchanged();
  });

  test("an explicit registered model wins over the deferred default", async (t) => {
    const { start, settingsPath } = await setup(t);
    const inner = await start({ initialModel: { provider: "stand-in", modelId: "think" } });
    assert.equal(modelRef(inner), "stand-in/think");
    assert.deepEqual(modelChanges(inner), ["stand-in/think"]);
    assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).defaultProvider, "stand-in");
  });

  for (const enabledModels of [undefined, ["stand-in/*"]]) {
    test(`an already resolved default does no recovery work, scoped=${Boolean(enabledModels)}`, async (t) => {
      const { start, unchanged } = await setup(t, { defaultProvider: "stand-in", defaultModel: "think", enabledModels });
      const refresh = t.mock.method(ModelRuntime.prototype, "refresh");
      const available = t.mock.method(ModelRuntime.prototype, "getAvailable");
      const inner = await start();
      assert.deepEqual(modelChanges(inner), ["stand-in/think"]);
      assert.equal(refresh.mock.calls.filter(({ arguments: [options] }) => options?.signal).length, 0);
      assert.equal(available.mock.callCount(), 1, "only the construction-time scope lookup runs");
      await unchanged();
    });
  }

  test("without a default or enabledModels, the SDK's initial selection needs no recovery", async (t) => {
    const { start, unchanged } = await setup(t, { defaultProvider: undefined, defaultModel: undefined });
    const available = t.mock.method(ModelRuntime.prototype, "getAvailable");
    const inner = await start();
    assert.equal(modelRef(inner), "stand-in/plain");
    assert.equal(available.mock.callCount(), 1);
    await unchanged();
  });

  test("the readiness barrier's skip path adds no I/O and only microtask overhead", async (t) => {
    const { dir, start, unchanged } = await setup(t, { defaultProvider: "stand-in", defaultModel: "think" });
    await start();
    const wrapper = [...globalThis.__piSessions.values()].find((session) => session.cwd === dir);
    const available = t.mock.method(wrapper.inner.modelRuntime, "getAvailable");
    const refresh = t.mock.method(wrapper.inner.modelRuntime, "refresh");
    const flush = t.mock.method(wrapper.inner.settingsManager, "flush");
    const measure = async (wait) => {
      const started = performance.now();
      for (let i = 0; i < 2_000; i++) await wait();
      return (performance.now() - started) / 2_000;
    };
    const baseline = [];
    const barrier = [];
    for (let i = 0; i < 7; i++) {
      baseline.push(await measure(() => wrapper.waitForExtensionsBound()));
      barrier.push(await measure(() => {
        wrapper.startupPromise = null; // Include the first-call preference handling, not just a cached promise.
        return wrapper.waitUntilReady();
      }));
    }
    const median = (samples) => samples.sort((a, b) => a - b)[3];
    t.diagnostic(`skip readiness: ${(median(barrier) * 1000).toFixed(2)} us/call; extension-only: ${(median(baseline) * 1000).toFixed(2)} us/call`);
    assert.equal(available.mock.callCount(), 0);
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(flush.mock.callCount(), 0);
    await unchanged();
  });

  test("Chat-only loads no late provider and keeps its implicit fallback without writing settings", async (t) => {
    const { start, unchanged } = await setup(t);
    const inner = await start({ toolNames: [] });
    assert.equal(inner.modelRuntime.getModel("late", "model"), undefined);
    assert.equal(modelRef(inner), "stand-in/plain");
    await unchanged();
  });

  test("a resumed conversation is not switched from its saved model to the late settings default", async (t) => {
    const { dir, start, unchanged } = await setup(t);
    const manager = SessionManager.create(dir, join(dir, "sessions"));
    manager.appendModelChange("stand-in", "think");
    manager.appendThinkingLevelChange("low");
    manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
    const inner = await start({}, manager);
    assert.equal(modelRef(inner), "stand-in/think");
    assert.equal(inner.thinkingLevel, "low");
    await unchanged();
  });

  test("an empty persisted subagent is not retargeted to the parent's late settings default", async (t) => {
    const { dir, start, unchanged } = await setup(t);
    const manager = SessionManager.create(dir, join(dir, "sessions"));
    manager.appendCustomEntry("pi-web:subagent", {
      version: 1, parentSessionId: "parent", parentSessionPath: join(dir, "parent.jsonl"),
      resourceSnapshot: { version: 1, tools: ["read"], appendSystemPrompt: [], loadExtensions: true, loadSkills: false },
    });
    // Persist the metadata without adding a message, exercising the explicit subagent guard.
    await mkdir(dirname(manager.getSessionFile()), { recursive: true });
    await writeFile(manager.getSessionFile(), [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const inner = await start({}, manager);
    assert.ok(inner.modelRuntime.getModel("late", "model"));
    assert.equal(modelRef(inner), "stand-in/plain");
    await unchanged();
  });

  test("a provider with a hanging refreshModels cannot hold startup or switch models after its deadline", { timeout: 5_000 }, async (t) => {
    const { start, unchanged } = await setup(t);
    const providerEntered = Promise.withResolvers();
    const recoveryEntered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const register = ModelRuntime.prototype.registerNativeProvider;
    t.mock.method(ModelRuntime.prototype, "registerNativeProvider", function (provider) {
      if (provider.id === "late") provider = { ...provider, refreshModels: () => {
        providerEntered.resolve();
        return release.promise; // Deliberately ignores AbortSignal, like a broken extension.
      } };
      return register.call(this, provider);
    });
    const refresh = ModelRuntime.prototype.refresh;
    t.mock.method(ModelRuntime.prototype, "refresh", function (options) {
      if (options?.signal) recoveryEntered.resolve(options.signal);
      return refresh.call(this, options);
    });
    const errors = t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const starting = start();
    const [signal] = await Promise.all([recoveryEntered.promise, providerEntered.promise]);
    t.mock.timers.tick(15_000);
    const inner = await starting;
    assert.equal(signal.aborted, true);
    assert.equal(modelRef(inner), "stand-in/plain");
    assert.equal(globalThis.__piStartLocks.size, 0);
    assert.ok(errors.mock.calls.some(({ arguments: args }) => args.join(" ").includes("Startup model recovery timed out")));
    release.resolve();
    await inner.modelRuntime.refresh({ allowNetwork: false });
    await new Promise(setImmediate);
    assert.deepEqual(modelChanges(inner), ["stand-in/plain"]);
    await unchanged();
  });

  test("a hanging scope await is bounded and cannot apply a late model switch", { timeout: 5_000 }, async (t) => {
    const { start, unchanged } = await setup(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = ModelRuntime.prototype.getAvailable;
    let lateOperation;
    t.mock.method(ModelRuntime.prototype, "getAvailable", function (provider, options) {
      if (options?.signal) {
        entered.resolve(options.signal);
        lateOperation = release.promise.then(() => original.call(this, provider));
        return lateOperation; // Ignore cancellation, then return a successful result after timeout.
      }
      return original.call(this, provider, options);
    });
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const starting = start();
    const signal = await entered.promise;
    t.mock.timers.tick(15_000);
    const inner = await starting;
    assert.equal(signal.aborted, true);
    assert.equal(modelRef(inner), "stand-in/plain");
    assert.equal(globalThis.__piStartLocks.size, 0);
    release.resolve();
    await lateOperation;
    await new Promise(setImmediate);
    assert.deepEqual(modelChanges(inner), ["stand-in/plain"]);
    await unchanged();
  });

  for (const timedOut of [false, true]) {
    test(`extension UI stays usable during model selection, deadline expired=${timedOut}`, { timeout: 5_000 }, async (t) => {
      const { dir, start, unchanged } = await setup(t);
      await writeFile(join(dir, "extensions", "late.ts"), LATE_EXTENSION.replace(
        '  pi.on("session_start",',
        '  pi.on("model_select", async (_event, ctx) => { await ctx.ui.confirm("Ready?", "Choose model"); });\n  pi.on("session_start",',
      ));
      const dialog = Promise.withResolvers();
      const createUi = AgentSessionWrapper.prototype.createExtensionUiContext;
      t.mock.method(AgentSessionWrapper.prototype, "createExtensionUiContext", function () {
        this.onEvent((event) => { if (event.method === "confirm") dialog.resolve({ wrapper: this, id: event.id }); });
        return createUi.call(this);
      });
      if (timedOut) {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        t.mock.method(console, "error", () => {});
      }
      const starting = start();
      const { wrapper, id } = await dialog.promise;
      let ready = false;
      const reading = wrapper.send({ type: "get_state" }).then((state) => { ready = true; return state; });
      await new Promise(setImmediate);
      assert.equal(ready, false);
      if (timedOut) {
        t.mock.timers.tick(15_000);
        await starting;
      }
      await wrapper.send({ type: "extension_ui_response", id, confirmed: true });
      const [inner, state] = await Promise.all([starting, reading]);
      await new Promise(setImmediate);
      assert.equal(modelRef(inner), "late/model");
      assert.equal(state.model.provider, "late");
      assert.equal(inner.thinkingLevel, timedOut ? "off" : "medium", "a timed-out setModel must not apply startup thinking when it later completes");
      await unchanged();
    });
  }

  test("the registered-wrapper fast path waits for recovery and explicit preference persistence", { timeout: 5_000 }, async (t) => {
    const { dir, start } = await setup(t);
    const recoveryEntered = Promise.withResolvers();
    const releaseRecovery = Promise.withResolvers();
    const preferenceEntered = Promise.withResolvers();
    const releasePreferences = Promise.withResolvers();
    const refresh = ModelRuntime.prototype.refresh;
    t.mock.method(ModelRuntime.prototype, "refresh", function (options) {
      if (!options?.signal) return refresh.call(this, options);
      recoveryEntered.resolve();
      return releaseRecovery.promise.then(() => refresh.call(this, options));
    });
    const starting = start({ thinkingLevel: "high" });
    await recoveryEntered.promise;
    const wrapper = [...globalThis.__piSessions.values()].find((session) => session.cwd === dir);
    assert.ok(wrapper?.isAlive());
    let preferencesReady = false;
    const settings = wrapper.inner.settingsManager;
    const flush = settings.flush;
    t.mock.method(settings, "flush", async () => {
      preferenceEntered.resolve();
      await releasePreferences.promise;
      await flush.call(settings);
      preferencesReady = true;
    });
    const calls = [];
    t.mock.method(wrapper.inner, "prompt", async (_message, options) => {
      assert.equal(preferencesReady, true);
      calls.push(modelRef(wrapper.inner));
      options.preflightResult("started");
    });
    let thinkingCommands = 0;
    const setThinking = settings.setModelThinkingLevel;
    // An explicit effort persists as the model's remembered level.
    t.mock.method(settings, "setModelThinkingLevel", function (provider, modelId, level) {
      if (level === "minimal") {
        assert.equal(preferencesReady, true);
        thinkingCommands++;
      }
      return setThinking.call(this, provider, modelId, level);
    });
    let modelCommands = 0;
    const setModel = wrapper.inner.setModel;
    t.mock.method(wrapper.inner, "setModel", function (model, options) {
      if (options?.persist) {
        assert.equal(preferencesReady, true);
        modelCommands++;
      }
      return setModel.call(this, model, options);
    });
    const prompting = wrapper.send({ type: "prompt", message: "hello" });
    const choosing = wrapper.send({ type: "set_thinking_level", level: "minimal" });
    const choosingModel = wrapper.send({ type: "set_model", provider: "late", modelId: "plain" });
    await new Promise(setImmediate);
    assert.deepEqual(calls, []);
    assert.equal(thinkingCommands, 0);
    assert.equal(modelCommands, 0);
    // UI replies bypass readiness, so a model_select extension can still ask a startup question.
    await wrapper.send({ type: "extension_ui_response", id: "not-a-dialog", confirmed: true });
    releaseRecovery.resolve();
    await preferenceEntered.promise;
    await new Promise(setImmediate);
    assert.deepEqual(calls, []);
    assert.equal(thinkingCommands, 0);
    assert.equal(modelCommands, 0);
    releasePreferences.resolve();
    await Promise.all([starting, prompting, choosing, choosingModel]);
    assert.deepEqual(calls, ["late/model"]);
    assert.equal(thinkingCommands, 1);
    assert.equal(modelCommands, 1);
  });

  const DIALOG_EXTENSION = LATE_EXTENSION.replace('pi.on("session_start", () => {', 'pi.on("session_start", async (_event, ctx) => {')
    .replace('    const faux =', `    const answer = await ctx.ui.confirm("Startup", "Continue?");
    ctx.ui.notify("startup answer: " + answer);
    const faux =`);

  test("extension argument completions are read-only and available at a startup dialog", { timeout: 10_000 }, async (t) => {
    const extension = DIALOG_EXTENSION.replace("export default function (pi) {", `export default function (pi) {
    const handler = () => { throw new Error("command handler must not run"); };
    pi.registerCommand("argument-test", { handler, getArgumentCompletions: async (prefix) => [
      { value: prefix + "done ", label: "Done", description: "An example" },
    ] });
    pi.registerCommand("plain-test", { handler });
    pi.registerCommand("throwing-test", { handler, getArgumentCompletions: () => { throw new Error("completion failed"); } });
  `);
    const { start } = await setup(t, {}, extension);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    const dialog = pendingDialog(wrapper);
    assert.equal((await wrapper.send({ type: "get_state" })).startupPending, true);
    const complete = (name, prefix) => wrapper.send({ type: "get_argument_completions", name, prefix });
    assert.deepEqual(await complete("argument-test", "prior  arg "), [{ value: "prior  arg done ", label: "Done", description: "An example" },]);
    assert.equal(await complete("plain-test", ""), null);
    assert.equal(await complete("unknown-test", ""), null);
    await assert.rejects(complete(1, ""), /name and prefix must be strings/);
    await assert.rejects(complete("argument-test", null), /name and prefix must be strings/);
    const warn = t.mock.method(console, "warn", () => {});
    assert.equal(await complete("throwing-test", ""), null);
    assert.ok(warn.mock.calls.some(({ arguments: [message] }) => String(message).includes("/throwing-test")));
    await wrapper.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
    await wrapper.waitUntilReady();
  });

  function pendingDialog(wrapper) {
    const events = [];
    wrapper.onEvent((event) => events.push(event))();
    const dialog = events.find((event) => event.method === "confirm");
    assert.ok(dialog, "a new subscriber gets the pending startup dialog");
    return dialog;
  }

  for (const resumed of [false, true]) {
    test(`${resumed ? "reopened" : "new"} session yields its id/state/commands at a startup dialog, but gates prompt/model writes`, { timeout: 10_000 }, async (t) => {
      const { dir, start, unchanged, settingsPath } = await setup(t, { defaultThinkingLevel: "low" }, DIALOG_EXTENSION);
      let manager;
      if (resumed) {
        manager = SessionManager.create(dir, join(dir, "sessions"));
        manager.appendModelChange("stand-in", "think");
        manager.appendThinkingLevelChange("high");
        manager.appendMessage({ role: "user", content: "saved", timestamp: 1 });
      }
      const inner = await start({ thinkingLevel: "high" }, manager, true);
      const wrapper = globalThis.__piSessions.get(inner.sessionId);
      assert.ok(wrapper.sessionId);
      const dialog = pendingDialog(wrapper);
      const state = await wrapper.send({ type: "get_state" });
      assert.equal(state.startupPending, true);
      assert.equal(state.model.provider, "stand-in", "state describes the actual stand-in, not an invented target");
      assert.ok((await wrapper.send({ type: "get_commands" })).commands);
      await unchanged();
      const promptedModels = [];
      t.mock.method(inner, "prompt", async (_message, options) => { promptedModels.push(modelRef(inner)); options.preflightResult("started"); });
      const prompt = wrapper.send({ type: "prompt", message: "hello" });
      let strictReadFinished = false;
      const strictRead = wrapper.send({ type: "get_state", waitUntilReady: true }).then((value) => { strictReadFinished = true; return value; });
      let modelWritten = false;
      const setModel = inner.setModel;
      t.mock.method(inner, "setModel", function (model, options) { if (options?.persist) modelWritten = true; return setModel.call(this, model, options); });
      const modelWrite = wrapper.send({ type: "set_model", provider: resumed ? "stand-in" : "late", modelId: resumed ? "think" : "model" });
      await new Promise(setImmediate);
      assert.deepEqual(promptedModels, []);
      assert.equal(strictReadFinished, false);
      assert.equal(modelWritten, false);
      const response = await wrapper.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
      assert.equal(response.startupPending, true);
      await Promise.all([prompt, strictRead, modelWrite, wrapper.waitUntilReady()]);
      assert.deepEqual(promptedModels, [resumed ? "stand-in/think" : "late/model"]);
      assert.equal(inner.thinkingLevel, "high");
      assert.equal((await wrapper.send({ type: "get_state" })).startupPending, false);
      const saved = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(saved.defaultThinkingLevel, "low");
      assert.deepEqual(saved.modelThinkingLevels, { [modelRef(inner)]: "high" });
    });
  }

  test("/api/agent/new ensure_session returns before the startup confirm is answered", { timeout: 10_000 }, async (t) => {
    const { dir, unchanged } = await setup(t, {}, DIALOG_EXTENSION);
    const { POST } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../app/api/agent/new/route.ts");
    const response = await POST(new Request("http://localhost/api/agent/new", {
      method: "POST", body: JSON.stringify({ type: "ensure_session", cwd: dir }),
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(result.sessionId);
    const wrapper = globalThis.__piSessions.get(result.sessionId);
    const state = await wrapper.send({ type: "get_state" });
    assert.deepEqual(result.model, { provider: state.model.provider, modelId: state.model.id });
    pendingDialog(wrapper);
    await unchanged();
  });

  test("shutdown cancels an unanswered startup dialog before waiting, and refuses any later UI", { timeout: 10_000 }, async (t) => {
    const { start, unchanged } = await setup(t, {}, DIALOG_EXTENSION);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    const ui = wrapper.createExtensionUiContext();
    pendingDialog(wrapper);
    const notices = [];
    wrapper.onEvent((event) => { if (event.method === "notify") notices.push(event.message); });
    await wrapper.shutdown();
    assert.ok(notices.includes("startup answer: false"));
    assert.equal(await wrapper.waitUntilDisposed(100), true);
    assert.equal(wrapper.pendingUiRequests.size, 0);
    assert.equal(modelRef(inner), "stand-in/plain", "closing skips deferred model writes");
    for (const ask of [() => ui.confirm("later", "?"), () => ui.select("later", ["yes"]),
      () => ui.input("later"), () => ui.editor("later"), () => ui.custom(() => ({ render: () => ["later"] }))]) {
      await assert.rejects(ask(), /closing|closed/);
    }
    await unchanged();
  });

  test("destroy cancels a startup dialog and rejects late dialogs/custom factories", { timeout: 10_000 }, async (t) => {
    const { start } = await setup(t, {}, DIALOG_EXTENSION);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    const ui = wrapper.createExtensionUiContext();
    pendingDialog(wrapper);
    wrapper.destroy();
    await assert.rejects(ui.confirm("late", "?"), /closing|closed/);
    await assert.rejects(ui.custom(() => ({ render: () => [] })), /closing|closed/);
    assert.equal(await wrapper.waitUntilDisposed(1000), true);
    assert.equal(wrapper.pendingUiRequests.size, 0);
  });

  for (const persisted of [false, true]) {
    test(`tool rebuild carries startup intent rather than the stand-in, persisted=${persisted}`, { timeout: 10_000 }, async (t) => {
      const { start, settingsPath } = await setup(t, { defaultThinkingLevel: "low" }, DIALOG_EXTENSION);
      const inner = await start({ thinkingLevel: "high" }, undefined, true);
      const wrapper = globalThis.__piSessions.get(inner.sessionId);
      if (persisted) wrapper.persistCommandOnlySession();
      const changed = await setRpcSessionTools(inner.sessionId, inner.sessionFile, undefined);
      assert.equal(changed.recreated, true);
      assert.notEqual(changed.session, wrapper);
      const dialog = pendingDialog(changed.session);
      await changed.session.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
      await changed.session.waitUntilReady();
      assert.equal(modelRef(changed.session.inner), "late/model");
      assert.equal(changed.session.inner.thinkingLevel, "high");
      const saved = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(saved.defaultThinkingLevel, "low");
      assert.deepEqual(saved.modelThinkingLevels, { "late/model": "high" });
      t.after(() => changed.session.shutdown());
    });
  }

  test("startup recovery does not overwrite a model chosen by the dialog handler", { timeout: 10_000 }, async (t) => {
    const extension = DIALOG_EXTENSION.replace('    const faux =', `    await pi.setModel(ctx.modelRegistry.find("stand-in", "think"));
    const faux =`);
    const { start, unchanged } = await setup(t, {}, extension);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    const dialog = pendingDialog(wrapper);
    await wrapper.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
    await wrapper.waitUntilReady();
    assert.equal(modelRef(inner), "stand-in/think");
    await unchanged();
  });

  test("startup recovery keeps thinking selected by the dialog handler", { timeout: 10_000 }, async (t) => {
    const extension = DIALOG_EXTENSION.replace('    const faux =', '    pi.setThinkingLevel("low");\n    const faux =');
    const { start, unchanged } = await setup(t, { enabledModels: ["stand-in/think:high", "late/*:high"] }, extension);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    assert.equal(inner.thinkingLevel, "high");
    const dialog = pendingDialog(wrapper);
    await wrapper.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
    await wrapper.waitUntilReady();
    assert.equal(modelRef(inner), "late/model");
    assert.equal(inner.thinkingLevel, "low");
    await unchanged();
  });

  test("shutdown bounds binding even if the handler ignores its cancelled answer", { timeout: 10_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const extension = DIALOG_EXTENSION.replace('    const faux =', '    if (!answer) await new Promise(() => {});\n    const faux =');
    const { start } = await setup(t, {}, extension);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    const errors = t.mock.method(console, "error", () => {});
    const closing = wrapper.shutdown();
    await new Promise(setImmediate);
    t.mock.timers.tick(5_000);
    await closing;
    assert.equal(wrapper.isAlive(), false);
    assert.equal(await wrapper.waitUntilDisposed(100), true);
    assert.match(errors.mock.calls.flatMap((call) => call.arguments).join(" "), /session_start handlers still running/);
  });

  test("Stop cancels a prompt still waiting on a startup dialog", { timeout: 10_000 }, async (t) => {
    const { start } = await setup(t, {}, DIALOG_EXTENSION);
    const inner = await start({}, undefined, true);
    const wrapper = globalThis.__piSessions.get(inner.sessionId);
    pendingDialog(wrapper);
    const prompted = t.mock.method(inner, "prompt", async (_message, options) => options.preflightResult("started"));
    const prompt = wrapper.send({ type: "prompt", message: "hello" });
    await new Promise(setImmediate);
    // Stop answers the startup dialog, which lets startup finish; the prompt queued behind it must not run.
    await wrapper.send({ type: "abort" });
    await assert.rejects(prompt, { name: "AbortError" });
    assert.equal(prompted.mock.callCount(), 0);
  });

  test("a tool rebuild of a started session keeps its model without writing global defaults", { timeout: 10_000 }, async (t) => {
    const { dir, start, unchanged } = await setup(t, { defaultThinkingLevel: "low" });
    const manager = SessionManager.create(dir, join(dir, "sessions"));
    manager.appendModelChange("stand-in", "think");
    manager.appendThinkingLevelChange("high");
    manager.appendMessage({ role: "user", content: "saved", timestamp: 1 });
    const inner = await start({}, manager);
    globalThis.__piSessions.get(inner.sessionId).persistCommandOnlySession();
    const changed = await setRpcSessionTools(inner.sessionId, inner.sessionFile, []);
    t.after(() => changed.session.shutdown());
    assert.equal(changed.recreated, true);
    assert.equal(modelRef(changed.session.inner), "stand-in/think");
    assert.equal(changed.session.inner.thinkingLevel, "high");
    await unchanged();
  });
}

// Model configuration
{
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { writeModelsConfig } = await jiti.import("./models-config-store.ts");

  async function fixture(t) {
    const dir = await mkdtemp(join(testRoot, "agent-"));
    const cwd = join(dir, "project");
    await mkdir(cwd);
    process.env.PI_CODING_AGENT_DIR = dir;
    const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
    t.after(() => assert.equal(network.mock.callCount(), 0, "model selection must stay offline"));
    const config = { providers: { synthetic: {
      baseUrl: "https://synthetic.invalid", api: "openai-completions", apiKey: "synthetic-not-a-key",
      models: [{ id: "primary", reasoning: true, contextWindow: 32000, maxTokens: 1024 }, { id: "other", reasoning: true }],
    } } };
    const save = () => writeModelsConfig(config, join(dir, "models.json"));
    save();
    const settingsPath = join(dir, "settings.json");
    await writeFile(settingsPath, JSON.stringify({ defaultThinkingLevel: "low" }));
    const { session: wrapper } = await startRpcSession(`__new__${dir}`, "", cwd, {
      toolNames: [], initialModel: { provider: "synthetic", modelId: "primary" }, thinkingLevel: "high",
    });
    t.after(() => wrapper.shutdown());
    return { wrapper, config, save, settingsPath };
  }

  const select = (wrapper, modelId = "primary") => wrapper.send({ type: "set_model", provider: "synthetic", modelId });

  test("same-id selection reloads saved definitions offline, preserves thinking and persists the model choice", async (t) => {
    const { wrapper, config, save, settingsPath } = await fixture(t);
    const { inner } = wrapper;
    inner.setThinkingLevel("medium");
    Object.assign(config.providers.synthetic.models[0], {
      contextWindow: 64000, baseUrl: "https://synthetic.invalid/v2", compat: { supportsDeveloperRole: false },
    });
    save();
    assert.equal(inner.model.contextWindow, 32000, "saving alone leaves the live definition alone");
    const refresh = t.mock.method(inner.modelRuntime, "refresh");
    const setModel = t.mock.method(inner, "setModel");
    const result = await select(wrapper);
    assert.equal(inner.model.contextWindow, 64000);
    assert.deepEqual(result, { id: "primary", provider: "synthetic", thinkingLevel: "medium" });
    assert.equal(inner.model.baseUrl, "https://synthetic.invalid/v2");
    assert.equal(inner.model.compat.supportsDeveloperRole, false);
    assert.equal(refresh.mock.calls[0].arguments[0].allowNetwork, false);
    assert.deepEqual(refresh.mock.calls[0].arguments[0].providers, ["synthetic"]);
    assert.ok(refresh.mock.calls[0].arguments[0].signal instanceof AbortSignal);
    assert.deepEqual(setModel.mock.calls[0].arguments[1], { persist: true });
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(settings.defaultProvider, "synthetic");
    assert.equal(settings.defaultModel, "primary");
    assert.equal(settings.defaultThinkingLevel, "low", "an explicit effort never moves the global default");
    assert.deepEqual(settings.modelThinkingLevels, { "synthetic/primary": "high" }, "the startup effort belongs to its model");

    config.providers.synthetic.models[0].reasoning = false;
    save();
    assert.equal((await select(wrapper)).thinkingLevel, "off", "SDK clamps to the new capabilities");
  });

  test("unchanged selections do not rebind or append transcript entries but become the default again", async (t) => {
    const { wrapper, settingsPath } = await fixture(t);
    wrapper.inner.settingsManager.setDefaultModelAndProvider("synthetic", "other"); // chosen in another session
    const before = wrapper.inner.sessionManager.getEntries();
    const selected = wrapper.inner.model;
    const setModel = t.mock.method(wrapper.inner, "setModel");
    assert.equal((await select(wrapper)).thinkingLevel, "high");
    assert.strictEqual(wrapper.inner.model, selected);
    assert.deepEqual(wrapper.inner.sessionManager.getEntries(), before);
    assert.equal(setModel.mock.callCount(), 0);
    await wrapper.inner.settingsManager.flush();
    assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).defaultModel, "primary");
  });

  test("a refresh deadline keeps the cached selection usable", async (t) => {
    const { wrapper } = await fixture(t);
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 15_000); return timeout(10); });
    t.mock.method(wrapper.inner.modelRuntime, "refresh", ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    // AbortSignal timers are unref'ed; keep this isolated test alive until its deadline.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      assert.equal((await select(wrapper)).thinkingLevel, "high");
    } finally {
      clearTimeout(keepAlive);
    }
  });

  test("an effort picked with or for a model is remembered for it and reapplied when switching back", async (t) => {
    const { wrapper, settingsPath } = await fixture(t);
    assert.deepEqual(
      await wrapper.send({ type: "set_model", provider: "synthetic", modelId: "other", thinkingLevel: "low" }),
      { id: "other", provider: "synthetic", thinkingLevel: "low" },
    );
    await wrapper.send({ type: "set_thinking_level", level: "medium" });
    assert.equal((await select(wrapper)).thinkingLevel, "high", "primary keeps the level it started with");
    assert.equal((await select(wrapper, "other")).thinkingLevel, "medium");
    await wrapper.inner.settingsManager.flush();
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(settings.modelThinkingLevels, { "synthetic/primary": "high", "synthetic/other": "medium" });
    assert.equal(settings.defaultThinkingLevel, "low", "the global default stays as configured");
    await assert.rejects(wrapper.send({ type: "set_model", provider: "synthetic", modelId: "other", thinkingLevel: "auto" }), /Invalid thinking level/);
    await assert.rejects(wrapper.send({ type: "set_thinking_level", level: "auto" }), /Invalid thinking level/);
  });

  test("failed refresh keeps cached selections usable; a model without a remembered level gets the global default", async (t) => {
    const { wrapper } = await fixture(t);
    t.mock.method(wrapper.inner.modelRuntime, "refresh", async () => { throw new Error("offline refresh failed"); });
    wrapper.inner.setThinkingLevel("medium");
    assert.equal((await select(wrapper)).thinkingLevel, "medium");
    assert.equal((await select(wrapper, "other")).thinkingLevel, "low", "what the menu shows for it, not the session's level");
    await assert.rejects(select(wrapper, "missing"), /Model not found/);
  });

  test("without a configured default, a model without a remembered level gets pi's default, not the session's level", async (t) => {
    const { wrapper, settingsPath } = await fixture(t);
    await writeFile(settingsPath, "{}");
    await wrapper.inner.settingsManager.reload();
    assert.equal(wrapper.inner.thinkingLevel, "high");
    assert.equal((await select(wrapper, "other")).thinkingLevel, "medium");
  });
}

// SDK queues
{
  const { AgentSessionWrapper } = await makeJiti(import.meta.url).import("./rpc-manager.ts");
  const tick = () => new Promise(setImmediate);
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

  test("installed SDK: a run failed only when its last reply is an error", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "run-outcome-sdk-"));
    const { session, faux } = await sdkQueueSession(dir, "test", { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }, { tools: [] });
    const wrapper = startWrapper(t, dir, session), ends = [];
    wrapper.onEvent((event) => { if (["agent_settled", "prompt_done"].includes(event.type)) ends.push([event.type, event.failed]); });
    const failure = (errorMessage) => fauxAssistantMessage([], { stopReason: "error", errorMessage });
    for (const [replies, failed] of [
      [[failure("401 Incorrect API key provided")], true],
      [[failure("overloaded_error: Overloaded"), fauxAssistantMessage([fauxText("OK")])], false],
      [[failure("Request was aborted.")], false],
    ]) {
      ends.length = 0;
      faux.setResponses(replies);
      await wrapper.send({ type: "prompt", message: "go" });
      await until(() => ends.length === 2);
      assert.deepEqual(ends, [["agent_settled", failed], ["prompt_done", failed]]);
      assert.equal((await wrapper.send({ type: "get_state" })).lastRunFailed, failed);
    }
  });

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
      for (let i = 0; wrapper.isRunning() && i < 100; i++) await new Promise(setImmediate);
      assert.equal(wrapper.isRunning(), false);
      const users = () => session.messages.filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : message.content[0].text);
      assert.deepEqual(users(), ["start"]);
      assert.ok(session.messages.some((message) => message.role === "custom" && message.customType === "note" && message.details.keep));
      await wrapper.send({ type: "prompt", message: "next" });
      for (let i = 0; wrapper.isRunning() && i < 100; i++) await new Promise(setImmediate);
      assert.deepEqual(users(), ["start", "next"]);
    });
  }
}

// Command-only persistence
{
  test("a leading shell command persists a real SDK session and its first prompt appends to the same file", { timeout: 15_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-shell-first-"));
    const { fauxAssistantMessage, fauxProvider, fauxText } = await import("@earendil-works/pi-ai");
    const { createAgentSessionServices, createAgentSessionFromServices, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./rpc-manager.ts");
    let wrapper;
    try {
      const cwd = join(root, "project");
      await mkdir(cwd);
      const faux = fauxProvider({ models: [{ id: "fixture" }] });
      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
      modelRuntime.registerNativeProvider(faux.provider);
      const services = await createAgentSessionServices({ cwd, agentDir: root, modelRuntime, settingsManager: SettingsManager.inMemory() });
      const manager = SessionManager.create(cwd, join(root, "new", "sessions"));
      const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel("fixture") });
      wrapper = new AgentSessionWrapper(session, { suppressCompletionNotifications: true });
      wrapper.start();
      wrapper.beginExtensionBinding();
      const file = session.sessionFile;
      assert.equal(existsSync(dirname(file)), false);
      const shell = await wrapper.send({ type: "bash", command: "echo shell-first" });
      assert.match(shell.output, /shell-first/);
      const initial = await readFile(file, "utf8");
      assert.ok(initial.includes('"role":"bashExecution"'));
      const settled = Promise.withResolvers();
      wrapper.onEvent((event) => {
        if (event.type === "prompt_done") settled.resolve();
        if (event.type === "prompt_error") settled.reject(new Error(JSON.stringify(event)));
      });
      faux.setResponses([fauxAssistantMessage([fauxText("Assistant reply")])]);
      await wrapper.send({ type: "prompt", message: "User prompt" });
      await settled.promise;
      assert.equal(session.sessionFile, file);
      const final = await readFile(file, "utf8");
      assert.ok(final.startsWith(initial));
      const entries = final.trim().split("\n").map(JSON.parse);
      assert.equal(entries.filter((entry) => entry.type === "session").length, 1);
      assert.deepEqual(entries.flatMap((entry) => [entry.message?.role].filter((role) => role === "user" || role === "assistant")), ["user", "assistant"]);
    } finally {
      await wrapper?.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
}

// Extension shutdown and reopen
{
  const { startRpcSession } = await createJiti(import.meta.url).import("./rpc-manager.ts");
  test("a retained file can be reopened normally after extension exit, without a session-id barrier", async (t) => {
    process.env.PI_CODING_AGENT_DIR = testRoot;
    const { session, realSessionId } = await startRpcSession("__new__reopen", "", testRoot, { toolNames: [] });
    t.after(() => session.shutdown());
    session.inner.sessionManager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
    const path = session.sessionFile;
    const bind = session.inner.bindExtensions;
    let request;
    session.inner.bindExtensions = async function (bindings) { request = bindings.shutdownHandler; await bind.call(this, bindings); };
    session.beginExtensionBinding(); await session.waitUntilReady();
    request();
    assert.equal(await session.waitUntilDisposed(2000), true);
    const next = await startRpcSession(realSessionId, path);
    t.after(() => next.session.shutdown());
    assert.notEqual(next.session, session);
    assert.equal(next.realSessionId, realSessionId);
    assert.equal(next.session.isAlive(), true);
  });
}
