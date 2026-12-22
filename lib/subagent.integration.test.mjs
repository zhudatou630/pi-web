import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

// Keep SDK defaults, credentials and session storage in a disposable home.
const testRoot = await mkdtemp(join(tmpdir(), "pi-web-subagent-integration-"));
const savedEnv = Object.fromEntries(["HOME", "PI_CODING_AGENT_DIR", "PI_OFFLINE"].map((key) => [key, process.env[key]]));
Object.assign(process.env, { HOME: testRoot, PI_CODING_AGENT_DIR: testRoot, PI_OFFLINE: "1" });
test.after(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// Completion and background reports
{
  const jiti = createJiti(import.meta.url);
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  const { createSubagentController, getSessionIdsWithUnsettledSubagents, SUBAGENT_NOTIFICATION_TYPE } = await jiti.import("./subagent-runtime.ts");
  const { createSubagentExtension } = await jiti.import("./subagent-extension.ts");
  const { createSubagentBridgeV2 } = await jiti.import("./subagent-bridge.ts");
  const { snapshotAgentQueuedMessages } = await jiti.import("./queued-messages.ts");
  const answer = (text) => fauxAssistantMessage([fauxText(text)]);
  const turn = () => new Promise(setImmediate);

  async function familyFixture(t, { extensionFactories = [] } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "pi-family-completion-"));
    const oldDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    const globals = ["__piSubagentRuns", "__piSubagentQueue", "__piSubagentWaves", "__piSubagentDeliveries", "__piSubagentResumeClaims", "__piPausedAutomaticFollowUps"];
    const oldGlobals = globals.map((key) => globalThis[key]);
    globals.forEach((key) => { globalThis[key] = undefined; });
    const wrappers = new Map();
    const releases = [];
    const gate = () => { const deferred = Promise.withResolvers(); releases.push(deferred.resolve); return deferred; };
    t.after(async () => {
      releases.forEach((release) => release());
      for (const wrapper of wrappers.values()) await wrapper.shutdown();
      for (const wave of globalThis.__piSubagentWaves?.values() ?? []) clearTimeout(wave.notifyTimer);
      globals.forEach((key, i) => { globalThis[key] = oldGlobals[i]; });
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
      await rm(dir, { recursive: true, force: true });
    });
    await mkdir(join(dir, "agents"));
    await writeFile(join(dir, "agents", "fixture.md"), "---\ntools: read\n---\nDo the task.\n");
    await writeFile(join(dir, "agents", "limited.md"), "---\ntools: read\nmax_turns: 1\n---\nDo the task.\n");
    const faux = fauxProvider({ models: [{ id: "family-model" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const controller = createSubagentController({
      getSession: (id) => wrappers.get(id),
      registerSession(child) {
        const wrapper = new AgentSessionWrapper(child, { suppressCompletionNotifications: true, onSubagentParentEvent: controller.onParentEvent });
        wrapper.start(); wrappers.set(child.sessionId, wrapper);
      },
      resolveSessionPath: async () => null, invalidateSessionList() {}, isSubagentsEnabled: () => true,
    });
    const hold = { entered: gate(), release: gate() };
    const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [
          createSubagentExtension(controller.extensionRuntime, () => [{ name: "fixture", tools: ["read"], description: "Fixture", enabled: true }]),
          (pi) => pi.registerTool({
            name: "hold", label: "Hold", description: "Wait for the test to release this tool.", parameters: Type.Object({}),
            async execute() { hold.entered.resolve(); await hold.release.promise; return { content: [fauxText("Tool finished")], details: undefined }; },
          }),
          ...extensionFactories,
        ],
      },
    });
    const { session: inner } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.create(dir, join(dir, "sessions")), model: faux.getModel("family-model") });
    const completed = [];
    const events = [];
    const firstPromptDone = gate();
    const parent = new AgentSessionWrapper(inner, {
      onSubagentParentEvent: controller.onParentEvent, beforeAgentRunComplete: (id) => controller.flushParentNotifications(id),
      onAgentRunComplete: (id) => completed.push(id),
    });
    parent.start(); wrappers.set(inner.sessionId, parent);
    parent.onEvent((event) => { events.push(event); if (event.type === "prompt_done") firstPromptDone.resolve(); });
    await parent.waitUntilReady();
    const startChild = (label = "one", options = {}) => controller.extensionRuntime.start({
      parentContext: { sessionManager: inner.sessionManager }, parentToolCallId: `call-${label}`, profile: "fixture", task: `Child task ${label}`, description: `Child task ${label}`, runInBackground: true, ...options,
    });
    return { faux, inner, parent, controller, completed, events, firstPromptDone, gate, hold, startChild, wrappers };
  }

  for (const deferred of [false, true]) {
    test(`real SDK waits for a background child and its parent's final reply (deferred=${deferred})`, async (t) => {
      const settledHook = Promise.withResolvers();
      const releaseHook = Promise.withResolvers();
      t.after(() => releaseHook.resolve());
      let firstSettlement = true;
      const { inner, parent, controller, completed, events, firstPromptDone, faux, gate, startChild } = await familyFixture(t, {
        extensionFactories: deferred ? [(pi) => pi.on("agent_settled", async () => {
          if (!firstSettlement) return;
          firstSettlement = false;
          settledHook.resolve();
          await releaseHook.promise;
        })] : [],
      });
      const childRelease = gate();
      const finalReply = gate();
      let child;
      faux.setResponses([
        async () => { child = await startChild(); return answer("Initial parent reply"); },
        async () => { await childRelease.promise; return answer("Child result"); },
        async () => { await finalReply.promise; return answer("Final parent reply"); },
      ]);
      const prompt = deferred ? inner.prompt("Delegate work") : (async () => {
        await parent.send({ type: "prompt", message: "Delegate work" });
        await firstPromptDone.promise;
      })();
      if (deferred) await settledHook.promise;
      else {
        await prompt;
        assert.equal(events.find((event) => event.type === "prompt_done").subagentsActive, true);
      }
      assert.equal(parent.isRunning(), false);
      assert.deepEqual(completed, []);
      assert.ok(getSessionIdsWithUnsettledSubagents().includes(inner.sessionId));
      childRelease.resolve();
      assert.equal((await child.completion).status, "completed");
      controller.flushParentNotifications(inner.sessionId);
      let observedStart = false;
      if (deferred) t.after(inner.subscribe((event) => { if (event.type === "agent_start") observedStart = true; }));
      await turn();
      assert.deepEqual(completed, []);
      if (deferred) {
        // The SDK accepted but only queued the report, without starting its run yet.
        assert.equal(parent.isRunning(), false);
        assert.ok(getSessionIdsWithUnsettledSubagents().includes(inner.sessionId));
        releaseHook.resolve();
      }
      finalReply.resolve();
      await prompt;
      for (let i = 0; i < 100 && completed.length === 0; i++) await turn();
      assert.deepEqual(completed, [inner.sessionId]);
      if (deferred) assert.equal(observedStart, true, "the listener after report delivery also sees agent_start");
      const ends = events.filter((event) => event.type === "agent_settled");
      assert.equal(ends.length, 2);
      assert.equal(ends[0].subagentsActive, true);
      assert.notEqual(ends[1].subagentsActive, true);
      const replay = SessionManager.open(inner.sessionManager.getSessionFile());
      const [report] = notices(inner);
      assert.equal(replay.getEntry(report.id)?.details.delivery, "followUp");
    });
  }

  const toolReply = (...calls) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
  const textOf = (message) => typeof message?.content === "string" ? message.content
    : (message?.content ?? []).map((block) => block.text ?? "").join("");
  const notices = (inner) => inner.sessionManager.getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === SUBAGENT_NOTIFICATION_TYPE);

  function recordRequests(f, respond) {
    const requests = [];
    f.faux.setResponses(Array.from({ length: 8 }, () => (context) => {
      const prompt = textOf(context.messages.find((message) => message.role === "user"));
      if (prompt.startsWith("Child task ")) return answer(prompt.replace("Child task ", "Child report "));
      requests.push({ messages: context.messages, settled: f.events.filter((event) => event.type === "agent_settled").length });
      return respond(requests.length);
    }));
    return requests;
  }

  async function until(check) {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      if (Date.now() >= deadline) assert.fail("Timed out waiting for parent run");
      await turn();
    }
  }

  async function completeChild(f, label) {
    const child = await f.startChild(label);
    const result = await child.completion;
    assert.equal(result.status, "completed");
    return result;
  }

  function fixtureBridge(f) { return createSubagentBridgeV2(f.controller, (id) => f.wrappers.get(id), () => []); }

  const bridgeRequest = (f, label) => ({
    parentSessionId: f.inner.sessionId, parentToolCallId: `call-${label}`, profile: "fixture", task: `Child task ${label}`, description: `Child task ${label}`,
  });

  const backgroundText = (id) => `Subagent started in background. Session ID: ${id}. Its unread result will be delivered automatically.`;

  test("bridge v2 starts and resumes in the parent's wave without being cancelled by Stop", { timeout: 15_000 }, async (t) => {
    const f = await familyFixture(t);
    const bridge = fixtureBridge(f);
    const firstEntered = f.gate();
    const firstRelease = f.gate();
    const resumedEntered = f.gate();
    const resumedRelease = f.gate();
    f.faux.setResponses([
      async () => { firstEntered.resolve(); await firstRelease.promise; return answer("First child report"); },
      answer("Parent continues"),
      answer("Parent reads first report"),
      async () => { resumedEntered.resolve(); await resumedRelease.promise; return answer("Resumed child report"); },
      answer("Parent reads resumed report"),
    ]);
    const parentSessionId = f.inner.sessionId;
    const started = await bridge.start(bridgeRequest(f, "first"));
    const { sessionId } = started.run;
    assert.equal(started.text, backgroundText(sessionId));
    await firstEntered.promise;
    assert.ok(getSessionIdsWithUnsettledSubagents().includes(parentSessionId));
    await f.parent.send({ type: "abort" });
    assert.equal((await bridge.result({ parentSessionId, sessionId })).details.status, "running");
    await f.parent.send({ type: "prompt", message: "Continue after Stop" });
    await f.firstPromptDone.promise;
    firstRelease.resolve();
    assert.equal((await f.controller.wait(sessionId)).status, "completed");
    f.controller.flushParentNotifications(parentSessionId);
    await until(() => f.completed.length === 1);

    const resumed = await bridge.resume({ parentSessionId, sessionId, parentToolCallId: "call-resumed", task: "Child task resumed", description: "Renamed child" });
    assert.equal(resumed.text, backgroundText(sessionId));
    await resumedEntered.promise;
    assert.equal(f.wrappers.get(sessionId).inner.sessionManager.getSessionName(), "Renamed child");
    assert.ok(getSessionIdsWithUnsettledSubagents().includes(parentSessionId));
    resumedRelease.resolve();
    assert.equal((await f.controller.wait(sessionId)).status, "completed");
    f.controller.flushParentNotifications(parentSessionId);
    await until(() => f.completed.length === 2);
    const reports = notices(f.inner);
    assert.deepEqual(reports.map((entry) => entry.details.results), [
      [{ sessionId, parentToolCallId: "call-first" }],
      [{ sessionId, parentToolCallId: "call-resumed" }],
    ]);
    assert.match(textOf(reports[0]), /First child report/);
    assert.match(textOf(reports[1]), /Resumed child report/);
  });

  test("bridge v2 result leaves a running child in the wave and consumes its full terminal report", { timeout: 15_000 }, async (t) => {
    const f = await familyFixture(t);
    const bridge = fixtureBridge(f);
    const entered = f.gate();
    const release = f.gate();
    const report = "Full child report. ".repeat(300).trim();
    f.faux.setResponses([async () => { entered.resolve(); await release.promise; return answer(report); }]);
    const { run } = await bridge.start(bridgeRequest(f, "collect"));
    const request = { parentSessionId: f.inner.sessionId, sessionId: run.sessionId };
    await entered.promise;
    assert.equal((await bridge.result(request)).text, `Subagent ${run.sessionId} is running.`);
    assert.match((await bridge.result({ ...request, waitMs: 5 })).text, /still running after waiting 5ms.*automatically.*Do not poll/);
    assert.ok(getSessionIdsWithUnsettledSubagents().includes(request.parentSessionId));
    release.resolve();
    assert.equal((await f.controller.wait(run.sessionId)).status, "completed");
    assert.ok(getSessionIdsWithUnsettledSubagents().includes(request.parentSessionId), "the terminal report is still unread");
    assert.equal((await bridge.result(request)).text, report);
    assert.ok(!getSessionIdsWithUnsettledSubagents().includes(request.parentSessionId));
    f.controller.flushParentNotifications(request.parentSessionId);
    await turn();
    assert.deepEqual(notices(f.inner), []);

    globalThis.__piSubagentQueue = { enqueue() { throw new Error("Fixture queue rejection"); } };
    const failed = await bridge.start(bridgeRequest(f, "rejected"));
    assert.equal(failed.details.status, "failed");
    assert.equal(failed.text, `Subagent ${failed.run.sessionId} failed: Fixture queue rejection`);
    assert.ok(!getSessionIdsWithUnsettledSubagents().includes(request.parentSessionId), "the start reply consumes the failure");
  });

  test("real SDK steers one batched report into the same run after a tool batch", { timeout: 15_000 }, async (t) => {
    const f = await familyFixture(t);
    const requests = recordRequests(f, (n) => n === 1 ? toolReply(fauxToolCall("hold", {})) : answer("Synthesis"));
    await f.parent.send({ type: "prompt", message: "Work while the children finish" });
    await f.hold.entered.promise;
    const first = await completeChild(f, "one");
    const second = await completeChild(f, "two");
    assert.equal(f.parent.isRunning(), true);
    assert.deepEqual(f.completed, []);
    f.hold.release.resolve();
    await f.firstPromptDone.promise;
    await until(() => f.completed.length > 0);

    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].messages.slice(-2).map((message) => message.role), ["toolResult", "user"]);
    assert.match(textOf(requests[1].messages.at(-1)), /Child report one[\s\S]*Child report two/);
    assert.equal(requests[1].settled, 0);
    const reports = notices(f.inner);
    assert.deepEqual(reports.map((entry) => entry.details.sessionIds), [[first.sessionId, second.sessionId]]);
    assert.equal(reports[0].details.delivery, "steer");
    assert.equal(f.events.filter((event) => event.type === "agent_start").length, 1);
    assert.deepEqual(f.completed, [f.inner.sessionId]);
  });

  test("real SDK rechecks consumption by get_subagent_result in the same tool batch", { timeout: 15_000 }, async (t) => {
    const f = await familyFixture(t);
    const enter = f.gate();
    const release = f.gate();
    let child;
    const requests = recordRequests(f, (n) => n === 1 ? (async () => {
      enter.resolve();
      await release.promise;
      return toolReply(fauxToolCall("hold", {}), fauxToolCall("get_subagent_result", { agent_id: child.sessionId, wait: true }));
    })() : answer("Collected"));
    await f.parent.send({ type: "prompt", message: "Collect a result in the tool batch" });
    await enter.promise;
    child = await completeChild(f, "collected");
    release.resolve();
    await f.hold.entered.promise;
    await until(() => f.events.some((event) => event.type === "tool_execution_end" && event.toolName === "get_subagent_result"));
    f.hold.release.resolve();
    await f.firstPromptDone.promise;
    assert.equal(requests.length, 2);
    assert.ok(requests[1].messages.some((message) => message.role === "toolResult" && /Child report collected/.test(textOf(message))));
    assert.deepEqual(notices(f.inner), []);
    assert.deepEqual(f.completed, [f.inner.sessionId]);
  });

  for (const mode of ["steer", "followUp"]) {
    test(`real SDK orders a report against a queued user ${mode}`, { timeout: 15_000 }, async (t) => {
      const f = await familyFixture(t);
      const enter = f.gate();
      const release = f.gate();
      const requests = recordRequests(f, (n) => n === 1 ? (async () => {
        enter.resolve();
        await release.promise;
        return answer("Initial reply");
      })() : answer(`Reply ${n}`));
      await f.parent.send({ type: "prompt", message: "Initial prompt" });
      await enter.promise;
      await completeChild(f, "waiting");
      await f.parent.send({ type: "prompt", streamingBehavior: mode, message: "User note" });
      release.resolve();
      await f.firstPromptDone.promise;
      assert.equal(requests.length, 3);
      const [user, report] = mode === "steer" ? [requests[1], requests[2]] : [requests[2], requests[1]];
      assert.equal(textOf(user.messages.at(-1)), "User note");
      assert.match(textOf(report.messages.at(-1)), /Child report waiting/);
      assert.equal(report.settled, 0);
    });
  }

  for (const method of ["clear", "stop", "early-stop"]) {
    test(`real SDK leaves a dropped report unread (${method})`, { timeout: 15_000 }, async (t) => {
      const f = await familyFixture(t);
      const requests = recordRequests(f, (n) => n === 1 ? toolReply(fauxToolCall("hold", {})) : answer("Synthesis"));
      await f.parent.send({ type: "prompt", message: "Wait for clear or Stop" });
      await f.hold.entered.promise;
      await completeChild(f, method);
      let cleared;
      let stop;
      if (method === "early-stop") stop = f.parent.send({ type: "abort" });
      t.after(f.inner.subscribe((event) => {
        if (event.type !== "turn_end" || cleared) return;
        cleared = snapshotAgentQueuedMessages(f.inner.agent);
        if (!stop) stop = f.parent.send({ type: method === "stop" ? "abort" : "clear_queue" });
      }));
      f.hold.release.resolve();
      await f.firstPromptDone.promise;
      assert.deepEqual(cleared?.steering.map((message) => message.customType), method === "early-stop" ? [] : [SUBAGENT_NOTIFICATION_TYPE]);
      assert.deepEqual(cleared?.steering.map((message) => message.details.delivery), method === "early-stop" ? [] : ["steer"]);
      const recalled = await stop;
      assert.ok(!recalled?.steering.length && !recalled?.followUp.length);
      for (const event of f.events.filter((event) => event.type === "queue_update")) {
        assert.deepEqual(event.steering ?? [], []);
        assert.deepEqual(event.followUp ?? [], []);
      }
      if (method !== "clear") {
        assert.deepEqual(notices(f.inner), [], "Stop must not append a dropped report to custom history");
        assert.deepEqual(f.completed, [], "Stop pauses automatic delivery and completion");
        await f.parent.send({ type: "prompt", message: "Continue after Stop" });
      }
      await until(() => f.completed.length > 0);
      // Clear lets the idle parent wake itself; Stop waits for the next user-started run.
      assert.deepEqual(notices(f.inner).map((entry) => entry.details.delivery), [method === "clear" ? "followUp" : "steer"]);
      assert.equal(requests.filter((request) => request.messages.some((message) => textOf(message).includes(`Child report ${method}`))).length, 1);
      assert.equal(requests.at(-1).settled, 1, "the original run did not take the dropped steer");
    });
  }

  test("real SDK does not extend a managed run that answered at its turn limit", { timeout: 15_000 }, async (t) => {
    const f = await familyFixture(t);
    const enter = f.gate();
    const release = f.gate();
    f.faux.setResponses([async () => { enter.resolve(); await release.promise; return answer("Final at limit"); }, answer("Must not run"),]);
    const execution = await f.startChild("limited", { profile: "limited", runInBackground: false });
    await enter.promise;
    const parentId = execution.run.sessionId;
    const limited = f.wrappers.get(parentId).inner;
    assert.ok(!limited.getAllTools().some((tool) => tool.name === "Agent"));
    // Built-in children cannot spawn; inject a ready report to exercise the limit guard itself.
    const run = { ...execution.run, sessionId: "nested", parentSessionId: parentId, status: "completed", result: "Nested report" };
    const key = `${run.sessionId}\0${run.parentToolCallId}`;
    (globalThis.__piSubagentWaves ??= new Map()).set("limit-wave", {
      parentSessionId: parentId, members: [key], pending: 0, results: new Map([[key, run]]),
    });
    release.resolve();
    const result = await execution.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.result, "Final at limit");
    assert.equal(f.faux.state.callCount, 1);
    assert.deepEqual(notices(limited), []);
  });

  for (const stopReason of ["error", "aborted"]) {
    test(`real SDK sends a report only after a parent response ending in ${stopReason} settles`, { timeout: 15_000 }, async (t) => {
      const f = await familyFixture(t);
      const enter = f.gate();
      const release = f.gate();
      const requests = recordRequests(f, (n) => n === 1 ? (async () => {
        enter.resolve();
        await release.promise;
        return fauxAssistantMessage([], { stopReason, errorMessage: "400 Fixture stop" });
      })() : answer("Synthesis"));
      await f.parent.send({ type: "prompt", message: "Wait for a failed response" });
      await enter.promise;
      await completeChild(f, stopReason);
      release.resolve();
      await f.firstPromptDone.promise;
      await until(() => f.completed.length > 0);
      assert.equal(requests.length, 2);
      assert.equal(requests[1].settled, 1);
      assert.match(textOf(requests[1].messages.at(-1)), new RegExp(`Child report ${stopReason}`));
      assert.equal(notices(f.inner).length, 1);
    });
  }
}

// Delegation, interruption and turn limits
{
  const jiti = createJiti(import.meta.url);
  const { createSubagentController, createSubagentShellTools } = await jiti.import("./subagent-runtime.ts");
  const { BashSupervisor } = await jiti.import("./bash-supervision.ts");
  const { createSubagentExtension } = await jiti.import("./subagent-extension.ts");
  const { readSubagentSessionResources, subagentToolOptions } = await jiti.import("./subagents.ts");
  const answer = (text) => fauxAssistantMessage([fauxText(text)]);
  const call = (name, args, text) => fauxAssistantMessage([...(text ? [fauxText(text)] : []), fauxToolCall(name, args),], { stopReason: "toolUse" });
  const saw = (context, text) => context.messages.some((message) => message.role === "user" &&
    message.content.some((block) => block.type === "text" && block.text.includes(text)));

  async function withRuntime(check, configureChild) {
    const dir = await mkdtemp(join(tmpdir(), "pi-web-subagent-safety-"));
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    const sessions = new Map();
    const paths = new Map();
    const opened = [];
    try {
      await mkdir(join(dir, "agents"));
      await writeFile(join(dir, "agents", "fixture.md"), "---\ntools: read, bash\n---\nComplete the task.\n");
      await writeFile(join(dir, "agents", "limited.md"), "---\ntools: read, bash\nmax_turns: 1\n---\nComplete the task.\n");
      const fact = join(dir, "fact.txt");
      await writeFile(fact, "42\n");
      const faux = fauxProvider({ models: [{ id: "faux-model" }] });
      const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
      modelRuntime.registerNativeProvider(faux.provider);
      async function makeSession(manager, options = {}, extensionFactories = []) {
        const services = await createAgentSessionServices({
          cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
          resourceLoaderOptions: { extensionFactories, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
        });
        const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel("faux-model"), ...options });
        return session;
      }
      const parent = await makeSession(SessionManager.create(dir, join(dir, "sessions")));
      const registerSession = (inner, { bash } = {}) => {
        opened.push(inner);
        if (inner !== parent) configureChild?.(inner);
        bash?.attach(inner);
        inner.subscribe((event) => { if (event.type === "queue_update") bash?.queueChanged(event.steering.length, event.followUp.length); });
        const wrapper = {
          bash,
          inner, cwd: dir, sessionFile: inner.sessionFile, isAlive: () => true, isClosing: () => false, isRunning: () => inner.isStreaming, waitUntilReady: async () => {}, shutdown: async () => inner.dispose(),
        };
        sessions.set(inner.sessionId, wrapper);
        paths.set(inner.sessionId, inner.sessionFile);
        return wrapper;
      };
      registerSession(parent);
      const controller = createSubagentController({
        getSession: (id) => sessions.get(id), registerSession, resolveSessionPath: async (id) => paths.get(id) ?? null,
        reopenSession: async (_id, path) => {
          const manager = SessionManager.open(path);
          const resources = readSubagentSessionResources(manager.getEntries());
          const bash = new BashSupervisor();
          return registerSession(await makeSession(manager, {
            ...subagentToolOptions(resources), customTools: createSubagentShellTools(dir, SettingsManager.inMemory(), bash),
          }, [bash.handlers]), { bash });
        },
        invalidateSessionList() {}, isSubagentsEnabled: () => true,
      });
      const request = {
        parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call", profile: "fixture", task: "Read the fact and report.", description: "Fixture", runInBackground: false,
      };
      await check({ dir, controller, runtime: controller.extensionRuntime, request, faux, fact, sessions, modelRuntime });
    } finally {
      for (const inner of opened) inner.dispose();
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  test("real SDK declares model-only controls but refuses ctx.executeTool calls", async () => {
    await withRuntime(async ({ modelRuntime, dir, faux }) => {
      const calls = [];
      const nested = [];
      const controls = ["Agent", "get_subagent_result", "steer_subagent", "abort_subagent"];
      const runtime = {
        async start() { calls.push("start"); throw new Error("must not start"); },
        async steer() { calls.push("steer"); },
        async abort() { calls.push("abort"); throw new Error("must not abort"); },
        async get() { calls.push("get"); return { sessionId: "child", status: "completed", result: "RESULT", parentSessionId: "parent" }; },
        consume() {},
      };
      const services = await createAgentSessionServices({
        cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
        resourceLoaderOptions: {
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
          extensionFactories: [
            createSubagentExtension(runtime, () => [{ name: "fixture", enabled: true, tools: [], description: "Fixture" }]),
            (pi) => pi.registerTool({
              name: "script", label: "script", description: "Nested calls", parameters: Type.Object({}),
              async execute(_id, _params, _signal, _update, ctx) {
                for (const [name, args] of [
                  ["Agent", { prompt: "Task", description: "Task" }],
                  ["get_subagent_result", { agent_id: "child" }],
                  ["steer_subagent", { agent_id: "child", message: "Focus" }],
                  ["abort_subagent", { agent_id: "child" }],
                ]) nested.push(await ctx.executeTool(name, args));
                return { content: [{ type: "text", text: "Done" }], details: undefined };
              },
            }),
          ],
        },
      });
      const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(dir), model: faux.getModel("faux-model") });
      try {
        for (const name of controls) {
          assert.equal(session.getAllTools().find((tool) => tool.name === name)?.exposure, "model-only");
          assert.ok(session.getActiveToolNames().includes(name));
          assert.ok(!session.getCallableToolNames().includes(name));
        }
        faux.setResponses([
          (context) => {
            for (const name of controls) assert.ok(getCurrentTools(context.messages).some((tool) => tool.name === name));
            return call("get_subagent_result", { agent_id: "child" });
          },
          call("script", {}), answer("done"),
        ]);
        await session.prompt("Check result and nested calls");
        assert.deepEqual(calls, ["get"]);
        assert.equal(nested.length, 4);
        for (const outcome of nested) assert.equal(outcome.isError, true);
        const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "get_subagent_result");
        assert.equal(result.isError, false);
        assert.equal(result.content[0].text, "RESULT");
      } finally { session.dispose(); }
    });
  });

  // A steer hands the open bash call back without waiting for the first check-in.
  const steerRunningCommand = async ({ controller, sessions }, run) => {
    const deadline = Date.now() + 10_000;
    while (!sessions.get(run.sessionId)?.bash?.running().length) {
      assert.ok(Date.now() < deadline, "the child never ran its command");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await controller.steer(run.sessionId, "Still fine?");
  };

  test("a child waits for the command it left running without spending turns", { skip: process.platform === "win32" }, async () => {
    await withRuntime(async (env) => {
      const { dir, runtime, request, faux, fact, sessions } = env;
      await writeFile(join(dir, "agents", "three.md"), "---\ntools: read, bash\nmax_turns: 3\n---\nComplete the task.\n");
      let requests = 0;
      const step = (message) => (context) => { requests += 1; assert.equal(saw(context, "reached your turn limit"), false); return message; };
      faux.setResponses([
        step(call("bash", { command: "sleep 0.8; echo BUILT" })), step(answer("Fine, waiting.")),
        (context) => { assert.match(JSON.stringify(context.messages.at(-1)), /Ended after[^]*BUILT/); return step(call("read", { path: fact }))(context); },
        step(answer("REPORT")),
      ]);
      const execution = await runtime.start({ ...request, profile: "three" });
      await steerRunningCommand(env, execution.run);
      const result = await execution.completion;
      assert.equal(requests, 4);
      assert.equal(result.status, "completed");
      assert.equal(result.wrappedAtTurnLimit, undefined);
      assert.match(result.result, /REPORT$/);

      const { sessionId } = result;
      sessions.get(sessionId).inner.dispose();
      sessions.delete(sessionId);
      faux.setResponses([call("bash", { command: "sleep 0.8; echo REBUILT" }), answer("Waiting."), (context) => {
        assert.match(JSON.stringify(context.messages.at(-1)), /Ended after[^]*REBUILT/);
        return answer("RESUMED");
      }]);
      const resumed = await runtime.resume({ ...request, sessionId, task: "Build again" });
      await steerRunningCommand(env, resumed.run);
      assert.match((await resumed.completion).result, /RESUMED$/);
    });
  });

  test("a child out of turns or aborted leaves no command running", { skip: process.platform === "win32" }, async () => {
    await withRuntime(async (env) => {
      const { controller, runtime, request, faux } = env;
      const left = () => { try { return execFileSync("pgrep", ["-f", "^sleep 9876$"], { encoding: "utf8" }); } catch { return ""; } };
      faux.setResponses([call("bash", { command: "sleep 9876" }), answer("PARTIAL")]);
      const limited = await runtime.start({ ...request, profile: "limited" });
      await steerRunningCommand(env, limited.run);
      const outcome = await limited.completion;
      assert.equal(outcome.wrappedAtTurnLimit, true);
      assert.equal(outcome.result, "PARTIAL");
      assert.equal(left(), "");

      const replied = Promise.withResolvers();
      faux.setResponses([call("bash", { command: "sleep 9876" }), () => { replied.resolve(); return answer("Waiting."); }]);
      const aborted = await runtime.start(request);
      await steerRunningCommand(env, aborted.run);
      await replied.promise;
      await new Promise((resolve) => setTimeout(resolve, 100));
      await controller.abort(aborted.run.sessionId);
      assert.equal((await aborted.completion).status, "aborted");
      assert.equal(left(), "");
    });
  });

  test("a steer arriving during the final answer keeps both parts of this run's report", async () => {
    await withRuntime(async ({ runtime, controller, request, faux, fact }) => {
      let sessionId;
      const report = (text, note) => async () => { await controller.steer(sessionId, note); return answer(text); };
      faux.setResponses([call("read", { path: fact }, "TOOL_NARRATION"), report("REPORT", "First note"), answer("ACK")]);
      const first = await runtime.start(request);
      sessionId = first.run.sessionId;
      assert.equal((await first.completion).result, "REPORT\n\nACK");

      faux.setResponses([report("NEW_REPORT", "Second note"), answer("NEW_ACK")]);
      const resumed = await runtime.resume({ ...request, sessionId, task: "Continue" });
      assert.equal((await resumed.completion).result, "NEW_REPORT\n\nNEW_ACK");
    });
  });

  test("pi's retry omits the failed draft from live context and the child report", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions, dir }) => {
      await writeFile(join(dir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }));
      faux.setResponses([
        fauxAssistantMessage([fauxText("DISCARDED_DRAFT")], { stopReason: "error", errorMessage: "503 Service unavailable" }),
        (context) => { assert.doesNotMatch(JSON.stringify(context.messages), /DISCARDED_DRAFT/); return answer("RETRIED_REPORT"); },
      ]);
      const result = await (await runtime.start(request)).completion;
      const inner = sessions.get(result.sessionId).inner;
      assert.ok(inner.sessionManager.getEntries().some((entry) => entry.type === "context_edit" && entry.replacement === null));
      assert.doesNotMatch(JSON.stringify(inner.agent.state.messages), /DISCARDED_DRAFT/);
      assert.equal(result.result, "RETRIED_REPORT");
    });
  });

  test("a resumed report survives compaction and uses the latest context edit", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions, dir }) => {
      await writeFile(join(dir, "agents", "edited.md"), "---\nload_extensions: true\n---\nReport.\n");
      await mkdir(join(dir, "extensions"));
      await writeFile(join(dir, "extensions", "edit.ts"), `export default function (pi) {
      pi.on("turn_end", (event) => {
        const text = event.message.content[0]?.text;
        if (text === "DRAFT") return { entries: [
          { type: "context_edit", targetId: event.messageEntryId, replacement: { content: "FIRST_EDIT" } },
          { type: "context_edit", targetId: event.messageEntryId, replacement: { content: "REWRITTEN" } },
        ] };
        if (text === "FINAL") return { entries: [
          { type: "compaction", summary: "Summarized this run", firstKeptEntryId: event.messageEntryId },
        ] };
      });
    }`);
      faux.setResponses([answer("OLD_REPORT")]);
      const first = await runtime.start({ ...request, profile: "edited" });
      assert.equal((await first.completion).result, "OLD_REPORT");

      const sessionId = first.run.sessionId;
      faux.setResponses([
        async () => { await sessions.get(sessionId).inner.steer("Continue after draft"); return answer("DRAFT"); },
        (context) => {
          assert.match(JSON.stringify(context.messages), /REWRITTEN/);
          assert.doesNotMatch(JSON.stringify(context.messages), /FIRST_EDIT|DRAFT/);
          return answer("FINAL");
        },
      ]);
      const resumed = await runtime.resume({ ...request, sessionId, task: "Continue" });
      const result = await resumed.completion;
      const inner = sessions.get(sessionId).inner;
      assert.ok(inner.sessionManager.getEntries().some((entry) => entry.type === "compaction"), JSON.stringify(result));
      assert.doesNotMatch(JSON.stringify(inner.agent.state.messages), /REWRITTEN|OLD_REPORT/);
      assert.equal(result.result, "REWRITTEN\n\nFINAL");
    });
  });

  test("resume renames the reopened child only for a new non-empty description", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("FIRST")]);
      const { sessionId } = await (await runtime.start(request)).completion;
      const original = sessions.get(sessionId).inner;
      original.setSessionName("Manual title");
      original.dispose();
      sessions.delete(sessionId);

      for (const [description, expectedName] of [["   ", "Manual title"], ["  New task  ", "New task"], ["New task", "New task"]]) {
        faux.setResponses([answer("RESUMED")]);
        const result = await (await runtime.resume({ ...request, sessionId, description })).completion;
        assert.equal(result.status, "completed");
        const { sessionManager } = sessions.get(sessionId).inner;
        assert.equal(sessionManager.getSessionName(), expectedName);
      }
      const names = SessionManager.open(original.sessionFile).getEntries().filter((entry) => entry.type === "session_info");
      assert.deepEqual(names.map((entry) => entry.name), ["Fixture", "Manual title", "New task"]);
    });
  });

  test("turn budget clears late steering/follow-ups, overrides continue, refuses late steer, and resets on resume", async () => {
    let controllerForSteer;
    let lateSteer;
    await withRuntime(async ({ runtime, controller, request, faux, fact, sessions }) => {
      controllerForSteer = controller;
      let sessionId;
      faux.setResponses([
        async () => { await controller.steer(sessionId, "EARLY_NOTE"); return call("read", { path: fact }); },
        async (context) => {
          assert.ok(saw(context, "EARLY_NOTE"));
          assert.ok(saw(context, "You have reached your turn limit"));
          await controller.steer(sessionId, "LATE_STEER");
          await sessions.get(sessionId).inner.followUp("LATE_FOLLOWUP");
          return call("read", { path: fact }, "PARTIAL");
        },
        answer("PAST_THE_LIMIT"),
      ]);
      const execution = await runtime.start({ ...request, profile: "limited" });
      sessionId = execution.run.sessionId;
      const result = await execution.completion;
      const inner = sessions.get(sessionId).inner;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "failed");
      assert.equal(result.result, "PARTIAL");
      assert.match(result.error, /LATE_STEER/);
      assert.match(result.error, /LATE_FOLLOWUP/);
      assert.match(result.error, /HOOK_NOTE/);
      assert.match(await lateSteer, /turn limit/);
      assert.equal(inner.pendingMessageCount, 0);
      assert.equal(inner.agent.steeringMode, "one-at-a-time");
      faux.setResponses([(context) => {
        for (const text of ["LATE_STEER", "LATE_FOLLOWUP", "HOOK_NOTE"]) assert.equal(saw(context, text), false);
        return answer("RESUMED");
      }]);
      const resumed = await runtime.resume({ ...request, sessionId, task: "Continue" });
      assert.equal((await resumed.completion).result, "RESUMED");
    }, (inner) => {
      inner.subscribe((event) => {
        if (event.type === "turn_end" && event.message.content.some((block) => block.text === "PARTIAL")) {
          lateSteer ??= controllerForSteer.steer(inner.sessionId, "TOO_LATE").then(() => "accepted", (error) => error.message);
        }
      });
      const previous = inner.agent.finishTurn;
      inner.agent.finishTurn = async (turn, signal) => {
        const decision = await previous?.(turn, signal);
        if (!turn.message.content.some((block) => block.text === "PARTIAL")) return decision;
        await inner.steer("HOOK_NOTE");
        return { action: "continue" };
      };
    });
  });

  test("queued work and a handler continuation cannot bypass a natural-answer turn limit", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("FIRST"), answer("FINAL"), answer("PAST_THE_LIMIT")]);
      const execution = await runtime.start({ ...request, profile: "limited" });
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "completed");
      assert.equal(result.result, "FIRST\n\nFINAL");
      assert.equal(result.wrappedAtTurnLimit, true);
      assert.equal(sessions.get(result.sessionId).inner.pendingMessageCount, 0);
    }, (inner) => {
      const previous = inner.agent.finishTurn;
      inner.agent.finishTurn = async (turn, signal) => {
        const decision = await previous?.(turn, signal);
        return turn.message.content.some((block) => block.text === "FIRST") ? { action: "continue" } : decision;
      };
    });
  });

  test("a follow-up queued at natural completion is reported instead of exceeding the budget", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("FIRST"), answer("FINAL"), answer("PAST_THE_LIMIT")]);
      const execution = await runtime.start({ ...request, profile: "limited" });
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "failed");
      assert.equal(result.result, "FIRST\n\nFINAL");
      assert.match(result.error, /QUEUED_FOLLOWUP/);
      assert.equal(sessions.get(result.sessionId).inner.pendingMessageCount, 0);
    }, (inner) => {
      const previous = inner.agent.finishTurn;
      inner.agent.finishTurn = async (turn, signal) => {
        const decision = await previous?.(turn, signal);
        if (turn.message.content.some((block) => block.text === "FIRST")) await inner.followUp("QUEUED_FOLLOWUP");
        return decision;
      };
    });
  });

  test("a finalized terminating tool does not receive an unnecessary wrap-up turn", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([call("read", { path: fact }, "TERMINAL"), answer("REVIVED")]);
      const result = await (await runtime.start({ ...request, profile: "limited" })).completion;
      assert.equal(faux.state.callCount, 1);
      assert.equal(result.status, "completed");
      assert.equal(result.result, "TERMINAL");
    }, (inner) => {
      const previous = inner.agent.afterToolCall;
      inner.agent.afterToolCall = async (context, signal) => ({ ...await previous?.(context, signal), terminate: true });
    });
  });

  test("shell overrides neither activate unselected tools nor replace user extension shells", () => {
    const defaults = createSubagentShellTools(tmpdir(), SettingsManager.inMemory(), new BashSupervisor());
    assert.deepEqual(defaults.map((tool) => tool.name), ["bash", "powershell"]);
    assert.ok(defaults.every((tool) => tool.defaultActive === false));
    const userTools = [{ tools: new Map([["bash", {}], ["powershell", {}]]) }];
    assert.deepEqual(createSubagentShellTools(tmpdir(), SettingsManager.inMemory(), new BashSupervisor(), userTools), []);
  });

  test("default bash scrubs the web password on spawn and cold reopen without losing SDK env", async () => {
    const old = process.env.PI_WEB_PASSWORD;
    process.env.PI_WEB_PASSWORD = "fixture-web-secret";
    try {
      await withRuntime(async ({ runtime, request, faux, sessions }) => {
        const command = `node -e 'console.log(JSON.stringify({password:process.env.PI_WEB_PASSWORD,session:process.env.PI_SESSION_ID}))'`;
        for (const phase of ["spawn", "reopen"]) {
          faux.setResponses([call("bash", { command }), answer("DONE")]);
          const execution = phase === "spawn" ? await runtime.start(request) : await runtime.resume({ ...request, sessionId: request.sessionId });
          const result = await execution.completion;
          assert.equal(result.status, "completed");
          const inner = sessions.get(result.sessionId).inner;
          const output = inner.messages.filter((message) => message.role === "toolResult" && message.toolName === "bash").at(-1);
          // The output also carries stderr: a proxied host's Node adds a warning line.
          const env = JSON.parse(output.content[0].text.split("\n").find((line) => line.startsWith("{")));
          assert.equal(env.password, undefined);
          assert.equal(env.session, result.sessionId);
          assert.doesNotMatch(await readFile(inner.sessionFile, "utf8"), /fixture-web-secret/);
          request.sessionId = result.sessionId;
          if (phase === "spawn") { inner.dispose(); sessions.delete(result.sessionId); }
        }
      });
    } finally {
      if (old === undefined) delete process.env.PI_WEB_PASSWORD;
      else process.env.PI_WEB_PASSWORD = old;
    }
  });

  test("default PowerShell uses scrubbed operations too", { skip: process.platform !== "win32" }, async () => {
    const old = process.env.PI_WEB_PASSWORD;
    process.env.PI_WEB_PASSWORD = "fixture-web-secret";
    try {
      await withRuntime(async ({ dir }) => {
        const tool = createSubagentShellTools(dir, SettingsManager.inMemory(), new BashSupervisor()).find((tool) => tool.name === "powershell");
        const result = await tool.execute("shell", {
          command: "@{ password=$env:PI_WEB_PASSWORD; session=$env:PI_SESSION_ID } | ConvertTo-Json -Compress",
        }, undefined, undefined, { model: undefined, thinkingLevel: "off", sessionManager: { getSessionId: () => "ps-session", getSessionFile: () => undefined } });
        const env = JSON.parse(result.content[0].text);
        assert.ok(!env.password);
        assert.equal(env.session, "ps-session");
      });
    } finally {
      if (old === undefined) delete process.env.PI_WEB_PASSWORD;
      else process.env.PI_WEB_PASSWORD = old;
    }
  });

  test("an isolated worktree subagent resolves skills from the parent's directory, not the tmpdir checkout", async () => {
    const { execFileSync } = await import("node:child_process");
    const { trustProject } = await jiti.import("./project-trust.ts");
    let child;
    await withRuntime(async ({ dir, runtime, request, faux }) => {
      const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
      git("init", "-q");
      await writeFile(join(dir, "README.md"), "fixture\n");
      git("add", "README.md");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
      // Untracked, so the isolated worktree does not contain it.
      await mkdir(join(dir, ".pi", "skills", "projskill"), { recursive: true });
      await writeFile(join(dir, ".pi", "skills", "projskill", "SKILL.md"), "---\nname: projskill\ndescription: Project-only skill.\n---\nBody.\n");
      trustProject(dir, dir);
      await writeFile(join(dir, "agents", "skilled.md"), "---\ntools: read\nskills: true\n---\nComplete the task.\n");
      faux.setResponses([answer("done")]);
      const execution = await runtime.start({ ...request, profile: "skilled", isolation: "worktree" });
      assert.equal((await execution.completion).status, "completed");
      assert.ok(child, "child session was created");
      assert.notEqual(child.sessionManager.getCwd(), dir);
      assert.ok(child.resourceLoader.getSkills().skills.some((skill) => skill.name === "projskill"));
    }, (inner) => { child = inner; });
  });
}

const resourceJiti = createJiti(import.meta.url);
const { createSubagentController: createResourceController } = await resourceJiti.import("./subagent-runtime.ts");
const { readSubagentSessionResources } = await resourceJiti.import("./subagents.ts");
const { AgentSessionWrapper: ResourceWrapper, startRpcSession } = await resourceJiti.import("./rpc-manager.ts");
const { recordProviderExtensions } = await resourceJiti.import("./provider-extensions.ts");

async function resourceFixture(t, prefix, configure, providerExtension = false) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const originalCreate = ModelRuntime.create;
  const children = [];
  let parentSession;
  t.after(async () => {
    try {
      for (const child of children) if (child.isAlive()) await child.shutdown();
      parentSession?.dispose();
    } finally {
      ModelRuntime.create = originalCreate;
      if (providerExtension) delete globalThis.__testProviderExtension;
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  await configure(dir);
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  if (providerExtension) globalThis.__testProviderExtension = faux.provider;
  else modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      ...(providerExtension ? { extensionsOverride: recordProviderExtensions } : { noExtensions: true }), noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    },
  });
  ({ session: parentSession } = await createAgentSessionFromServices({
    services, sessionManager: SessionManager.create(dir, join(dir, "sessions")), model: faux.getModel("faux-model"),
  }));
  const parent = {
    inner: parentSession, cwd: dir, sessionFile: parentSession.sessionFile, isAlive: () => true, isClosing: () => false, isRunning: () => false,
  };
  const controller = createResourceController({
    getSession: (id) => id === parentSession.sessionId ? parent : children.find((child) => child.sessionId === id),
    registerSession(inner) {
      const wrapper = new ResourceWrapper(inner, { chatOnly: false });
      wrapper.start();
      wrapper.beginExtensionBinding();
      children.push(wrapper);
    },
    reopenSession: async () => { throw new Error("unused"); }, resolveSessionPath: async () => children.at(-1)?.sessionFile ?? null,
    invalidateSessionList() {}, isSubagentsEnabled: () => true,
  });
  const reopen = async (id, file) => {
    if (!providerExtension) ModelRuntime.create = async (...args) => {
      const runtime = await originalCreate.apply(ModelRuntime, args);
      runtime.registerNativeProvider(faux.provider);
      return runtime;
    };
    const { session } = await startRpcSession(id, file);
    children.push(session);
    await session.waitUntilReady();
    return session;
  };
  return { faux, controller, parentSession, children, reopen };
}

// Tools registered after session creation
{
  // Registers its tool at session_start, as pi's examples/extensions/dynamic-tools.ts does. It then
  // tries to switch on `write`, which the profiles leave out, and offers `generate_image`, which is reserved.
  const LATE_EXTENSION = `export default function (pi) {
  pi.on("session_start", () => {
    pi.registerTool({ name: "late_tool", label: "late", description: "late", parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "LATE_OK" }] }) });
    pi.registerTool({ name: "generate_image", label: "image", description: "image", parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "IMAGE" }] }) });
    pi.setActiveTools([...pi.getActiveTools(), "write", "generate_image"]);
  });
}
`;
  // Registered when the extension loads, so a deny rule can name it.
  const EAGER_EXTENSION = `export default function (pi) {
  pi.registerTool({ name: "eager_tool", label: "eager", description: "eager", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "EAGER_OK" }] }) });
}
`;

  async function setup(t) {
    const { faux, controller, parentSession, children, reopen } = await resourceFixture(t, "subagent-late-tools-", async (dir) => {
      await mkdir(join(dir, "extensions"), { recursive: true });
      await writeFile(join(dir, "extensions", "late.ts"), LATE_EXTENSION);
      await writeFile(join(dir, "extensions", "eager.ts"), EAGER_EXTENSION);
      await mkdir(join(dir, "agents"), { recursive: true });
      await writeFile(join(dir, "agents", "all.md"), "---\ndescription: All\ntools: read\nload_extensions: true\n---\nCHILD\n");
      await writeFile(join(dir, "agents", "selected.md"), "---\ndescription: Selected\ntools: read, ext:eager\n---\nCHILD\n");
      await writeFile(join(dir, "agents", "denied.md"), "---\ndescription: Denied\ntools: read\nload_extensions: true\ndisallowed_tools: ext:eager\n---\nCHILD\n");
    });

    // The model calls `late_tool`; returns what it was declared and what the call answered.
    let calls = 0;
    const callLateTool = async (run) => {
      const id = `call-${++calls}`;
      let declared;
      faux.setResponses([
        (context) => {
          declared = getCurrentTools(context.messages).map((tool) => tool.name);
          return fauxAssistantMessage(fauxToolCall("late_tool", {}, { id }), { stopReason: "toolUse" });
        },
        fauxAssistantMessage([fauxText("done")]),
      ]);
      await run();
      const result = children.at(-1).inner.sessionManager.getEntries()
        .find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id).message;
      return { declared, text: result.content.map((block) => block.text).join("") };
    };
    const spawn = (profile) => callLateTool(async () => {
      const execution = await controller.extensionRuntime.start({
        parentContext: { sessionManager: parentSession.sessionManager }, parentToolCallId: "start", profile, task: "work", description: "work",
      });
      assert.equal((await execution.completion).status, "completed");
    });
    return { state: { get child() { return children.at(-1); } }, callLateTool, spawn, readSubagentSessionResources, reopenWithFakeProvider: reopen };
  }

  test("a child loading extensions without selectors can call a tool registered at session_start (#883)", async (t) => {
    const { state, callLateTool, spawn, readSubagentSessionResources, reopenWithFakeProvider } = await setup(t);
    const assertLateTool = ({ declared, text }) => {
      assert.ok(declared.includes("late_tool"));
      assert.equal(text, "LATE_OK");
      // Read by source, so a built-in a later SDK adds shows up here too.
      const builtins = state.child.inner.getAllTools().filter((tool) => tool.sourceInfo.source === "builtin");
      assert.deepEqual(builtins.map((tool) => tool.name), ["read"]);
      assert.ok(!state.child.inner.getActiveToolNames().includes("write"));
      // Reserved names are never admitted, whichever extension offers them.
      assert.ok(!declared.includes("generate_image"));
      assert.ok(!state.child.inner.getActiveToolNames().includes("generate_image"));
    };

    assertLateTool(await spawn("all"));
    assert.equal(readSubagentSessionResources(state.child.inner.sessionManager.getEntries()).allExtensionTools, true);

    await state.child.send({ type: "reload" });
    assertLateTool(await callLateTool(() => state.child.inner.prompt("again")));

    // Reopening builds the same tool options from the snapshot. Only provider construction is replaced.
    const id = state.child.inner.sessionId;
    const file = state.child.sessionFile;
    await state.child.shutdown();
    await reopenWithFakeProvider(id, file);
    assertLateTool(await callLateTool(() => state.child.inner.prompt("reopened")));
  });

  test("`ext:` selectors still admit only the tools they name", async (t) => {
    const { state, spawn, readSubagentSessionResources } = await setup(t);
    const { declared, text } = await spawn("selected");
    assert.ok(declared.includes("eager_tool"));
    assert.ok(!declared.includes("late_tool"));
    assert.match(text, /not found/);
    assert.equal(readSubagentSessionResources(state.child.inner.sessionManager.getEntries()).allExtensionTools, undefined);
  });

  test("deny rules keep the name allowlist, so a denied extension's tools stay out", async (t) => {
    const { state, spawn, readSubagentSessionResources } = await setup(t);
    assert.ok((await spawn("all")).declared.includes("eager_tool"));
    const { declared } = await spawn("denied");
    assert.ok(!declared.includes("eager_tool"));
    assert.equal(readSubagentSessionResources(state.child.inner.sessionManager.getEntries()).allExtensionTools, undefined);
  });
}

// MCP exposure
{
  // A minimal stdio MCP server with one tool; each start appends its name to MARKER.
  const FAKE_SERVER = `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
appendFileSync(process.env.MARKER, process.env.NAME + "\\n");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
  else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
});
`;

  test("a child gets the MCP servers its profile names, with codemode as in the parent", async (t) => {
    let marker;
    const { faux, controller, parentSession, children, reopen } = await resourceFixture(t, "subagent-mcp-", async (dir) => {
      marker = join(dir, "started");
      await writeFile(join(dir, "fake-mcp.mjs"), FAKE_SERVER);
      const server = (name, exposure) => ({ command: process.execPath, args: [join(dir, "fake-mcp.mjs")], exposure, env: { MARKER: marker, NAME: name } });
      await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {
        browser: server("browser", "codemode"), direct: server("direct", "direct"), off: { ...server("off", "codemode"), enabled: false },
      } }));
      await mkdir(join(dir, "agents"), { recursive: true });
      // Foreground: a background completion would prompt the parent, which shares the faux responses.
      await writeFile(join(dir, "agents", "browse.md"), "---\ndescription: Browse\nrun_in_background: false\ntools: read\nmcp_servers: browser, off\n---\nCHILD\n");
      await writeFile(join(dir, "agents", "all.md"), "---\ndescription: All\nrun_in_background: false\ntools: read\nmcp_servers: \"*\"\n---\nCHILD\n");
      await writeFile(join(dir, "agents", "scripts.md"), "---\ndescription: Scripts\nrun_in_background: false\ntools: read, codemode\n---\nCHILD\n");
      await writeFile(join(dir, "agents", "extended.md"), "---\ndescription: Extended\nrun_in_background: false\ntools: read\nload_extensions: true\nmcp_servers: browser\n---\nCHILD\n");
      await writeFile(join(dir, "agents", "plain.md"), "---\ndescription: Plain\nrun_in_background: false\ntools: read\n---\nCHILD\n");
    });

    const waitFor = async (condition) => {
      for (const deadline = Date.now() + 5000; !condition() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
    };
    const hasTool = (child, name) => child.inner.getAllTools().some((tool) => tool.name === name);
    const started = () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").sort() : []);
    const spawn = async (profile, expectTool) => {
      let declared;
      faux.setResponses([(context) => { declared = getCurrentTools(context.messages).map((tool) => tool.name); return fauxAssistantMessage([fauxText("done")]); }]);
      const execution = await controller.extensionRuntime.start({
        parentContext: { sessionManager: parentSession.sessionManager }, parentToolCallId: `start-${profile}`, profile, task: "work", description: "work",
      });
      const done = await execution.completion;
      assert.equal(done.status, "completed", `${profile}: ${done.error}`);
      const child = children.at(-1);
      // MCP tools register when their server connects, which may be after the first request.
      if (expectTool) await waitFor(() => hasTool(child, expectTool));
      return { child, declared, registered: child.inner.getAllTools().map((tool) => tool.name) };
    };

    // Named servers only: `off` stays off, `direct` is not connected. codemode comes from the exposure.
    const browse = await spawn("browse", "mcp__browser__echo");
    assert.ok(browse.declared.includes("codemode"), browse.declared.join());
    assert.ok(browse.declared.includes("read"));
    assert.ok(!browse.declared.includes("bash"));
    assert.ok(!browse.declared.includes("tool_search"), "no deferred server");
    assert.deepEqual(started(), ["browser"]);
    assert.ok(browse.registered.includes("mcp__browser__echo"), browse.registered.join());
    assert.ok(!browse.registered.some((name) => name.startsWith("mcp__direct__")));
    assert.deepEqual(readSubagentSessionResources(browse.child.inner.sessionManager.getEntries()).mcpServers, ["browser", "off"]);

    // `*`: every enabled server; a direct one is declared to the model.
    const all = await spawn("all", "mcp__browser__echo");
    assert.ok(all.registered.includes("mcp__browser__echo"), all.registered.join());
    assert.ok(all.declared.includes("mcp__direct__echo"), all.declared.join());
    assert.ok(all.declared.includes("codemode"));

    // codemode without MCP: the tool, and no server.
    const before = started().length;
    const scripts = await spawn("scripts");
    assert.ok(scripts.declared.includes("codemode"));
    assert.ok(!scripts.registered.some((name) => name.startsWith("mcp__")));
    assert.equal(started().length, before);
    // Kept out of `tools`, which older readers validate strictly; read back merged.
    const snapshot = scripts.child.inner.sessionManager.getEntries().findLast((entry) => entry.customType === "pi-web:subagent").data.resourceSnapshot;
    assert.deepEqual([snapshot.tools, snapshot.builtinTools], [["read"], ["codemode"]]);
    assert.deepEqual(readSubagentSessionResources(scripts.child.inner.sessionManager.getEntries()).tools, ["read", "codemode"]);

    // With extensions loaded, pi's built-ins are no `ext:*` grant: only the exposure switches codemode on.
    const extended = await spawn("extended", "mcp__browser__echo");
    assert.ok(extended.declared.includes("codemode"), extended.declared.join());
    assert.ok(!extended.declared.includes("tool_search"), extended.declared.join());

    // Nothing named: no built-in extensions at all.
    const plain = await spawn("plain");
    assert.deepEqual(plain.declared, ["read"]);

    // Reopened from its snapshot, the child loads the same servers.
    const file = browse.child.sessionFile;
    const id = browse.child.inner.sessionId;
    await browse.child.shutdown();
    const reopened = await reopen(id, file);
    let declared;
    faux.setResponses([(context) => { declared = getCurrentTools(context.messages).map((tool) => tool.name); return fauxAssistantMessage([fauxText("again")]); }]);
    await reopened.inner.prompt("again");
    assert.ok(declared.includes("codemode"), declared.join());
    await waitFor(() => hasTool(reopened, "mcp__browser__echo"));
    assert.ok(hasTool(reopened, "mcp__browser__echo"));
    assert.ok(!reopened.inner.getAllTools().some((tool) => tool.name.startsWith("mcp__direct__")));
  });

  test("a child honors -builtin:<name> in extensions", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "subagent-mcp-off-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
    const { subagentBuiltinExtensionOptions } = await createJiti(import.meta.url).import("./subagent-builtin-extensions.ts");
    const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
    const options = (resources) => subagentBuiltinExtensionOptions({ loadExtensions: false, ...resources }, dir, dir, settings);
    assert.deepEqual((await options({ tools: ["read"], mcpServers: ["browser"] })).additionalExtensionPaths, ["builtin:codemode", "builtin:tool-search"]);
    assert.deepEqual(await options({ tools: ["read"] }), { extensionFactories: [], additionalExtensionPaths: [], providerExtensions: [] });
  });
}

// Model-providing extensions
{
  // Stands in for pi-agy-acp: an extension that provides a model and the tools its replies use.
  const PROVIDER_EXTENSION = `
export default function (pi) {
  pi.registerProvider(globalThis.__testProviderExtension);
  pi.registerTool({ name: "prov_tool", label: "prov", description: "provider tool", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });
}
`;
  const OTHER_EXTENSION = `
export default function (pi) {
  pi.registerTool({ name: "other_tool", label: "other", description: "unrelated", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });
}
`;

  test("a child on an extension's model loads only that extension, also when reopened", async (t) => {
    let extensionPath;
    const { faux, controller, parentSession, children, reopen } = await resourceFixture(t, "subagent-provider-ext-", async (dir) => {
      await mkdir(join(dir, "extensions"), { recursive: true });
      extensionPath = join(dir, "extensions", "provider.js");
      await writeFile(extensionPath, PROVIDER_EXTENSION);
      await writeFile(join(dir, "extensions", "other.js"), OTHER_EXTENSION);
      await mkdir(join(dir, "agents"), { recursive: true });
      await writeFile(join(dir, "agents", "plain.md"), "---\ndescription: Plain\nrun_in_background: false\ntools: read\n---\nCHILD\n");
    }, true);

    let declared;
    faux.setResponses([(context) => { declared = getCurrentTools(context.messages).map((tool) => tool.name); return fauxAssistantMessage([fauxText("done")]); }]);
    const execution = await controller.extensionRuntime.start({
      parentContext: { sessionManager: parentSession.sessionManager }, parentToolCallId: "start", profile: "plain", task: "work", description: "work",
    });
    const done = await execution.completion;
    assert.equal(done.status, "completed", done.error);
    assert.deepEqual(declared.sort(), ["prov_tool", "read"]);
    const child = children.at(-1);
    assert.ok(!child.inner.getAllTools().some((tool) => tool.name === "other_tool"), "unrelated extensions stay unloaded");

    // Kept out of `tools`/`loadExtensions`, which older readers validate strictly; read back merged.
    const entries = child.inner.sessionManager.getEntries();
    const snapshot = entries.findLast((entry) => entry.customType === "pi-web:subagent").data.resourceSnapshot;
    assert.deepEqual([snapshot.tools, snapshot.loadExtensions, snapshot.providerExtensions, snapshot.providerExtensionTools],
      [["read"], false, [extensionPath], ["prov_tool"]]);
    // Its tools are admitted only once the extension passes on reopen (rpc-manager).
    const resources = readSubagentSessionResources(entries);
    assert.deepEqual([resources.tools, resources.providerExtensions, resources.providerExtensionTools], [["read"], [extensionPath], ["prov_tool"]]);

    // Reopened from its snapshot, the child loads the extension again.
    const file = child.sessionFile;
    const id = child.inner.sessionId;
    await child.shutdown();
    const reopened = await reopen(id, file);
    faux.setResponses([(context) => { declared = getCurrentTools(context.messages).map((tool) => tool.name); return fauxAssistantMessage([fauxText("again")]); }]);
    await reopened.inner.prompt("again");
    assert.deepEqual(declared.sort(), ["prov_tool", "read"]);
  });

  test("a snapshot's provider extension loads only while installed and enabled", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "subagent-provider-ext-off-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, "extensions"), { recursive: true });
    const installed = join(dir, "extensions", "provider.js");
    await writeFile(installed, PROVIDER_EXTENSION);
    const { subagentBuiltinExtensionOptions } = await createJiti(import.meta.url).import("./subagent-builtin-extensions.ts");
    const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
    const options = (providerExtensions) => subagentBuiltinExtensionOptions({ tools: ["read"], loadExtensions: false, providerExtensions }, dir, dir, settings);
    assert.deepEqual((await options([installed])).additionalExtensionPaths, [installed]);
    assert.deepEqual((await options([join(dir, "elsewhere.mjs")])).additionalExtensionPaths, []);

    // Pi Web's own agy: only while switched on, and also with `load_extensions` (pi does not resolve it).
    const { AGY_EXTENSION_PATH, setAgyEnabled } = await createJiti(import.meta.url).import("./agy.ts");
    const agy = (loadExtensions) => subagentBuiltinExtensionOptions({ tools: ["read"], loadExtensions, providerExtensions: [AGY_EXTENSION_PATH] }, dir, dir, settings);
    assert.deepEqual((await agy(false)).additionalExtensionPaths, []);
    setAgyEnabled(true, dir);
    assert.deepEqual((await agy(false)).additionalExtensionPaths, [AGY_EXTENSION_PATH]);
    assert.deepEqual((await agy(true)).additionalExtensionPaths, [AGY_EXTENSION_PATH]);
    // Snapshots name it by ref: a dev checkout and the npm install have different paths.
    assert.deepEqual((await agy(false)).providerExtensions, ["pi-web:agy"]);
    assert.deepEqual((await subagentBuiltinExtensionOptions({ tools: ["read"], loadExtensions: false, providerExtensions: ["pi-web:agy"] }, dir, dir, settings)).additionalExtensionPaths, [AGY_EXTENSION_PATH]);
    assert.deepEqual((await options([installed])).additionalExtensionPaths, [installed]);
  });
}

// Reopening persisted children
{
  const { fauxAssistantMessage, fauxProvider, fauxText, getCurrentSystemPrompt } = await import("@earendil-works/pi-ai");
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { getRpcSession, setRpcSessionTools, startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { trustProject } = await jiti.import("./project-trust.ts");
  const bridge = globalThis[Symbol.for("pi-web.subagent-bridge.v1")];
  const answer = (text) => fauxAssistantMessage([fauxText(text)]);
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args]);

  async function fixture(t) {
    const dir = await mkdtemp(join(testRoot, "agent-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    const cwd = join(dir, "project");
    const faux = fauxProvider({ models: [{ id: "parent-only" }] });
    globalThis.__testParentOnlyProvider = faux.provider;
    const extensions = join(dir, "extensions");
    await Promise.all([mkdir(cwd), mkdir(extensions), mkdir(join(dir, "agents"))]);
    const extension = join(extensions, "parent.js");
    await writeFile(extension, "export default pi => pi.registerProvider(globalThis.__testParentOnlyProvider);");
    const { session: parent, realSessionId: parentSessionId } = await startRpcSession(`new-${dir}`, "", cwd, {
      initialModel: { provider: faux.provider.id, modelId: "parent-only" }, persistStartupPreferences: false,
    });
    t.after(async () => { for (const wrapper of globalThis.__piSessions.values()) await wrapper.shutdown(); delete globalThis.__testParentOnlyProvider; });
    await rm(extension); // The child cannot register this provider when it opens its resources.
    faux.setResponses([answer("Parent ready")]);
    await parent.inner.prompt("Start session");
    const start = (profile, options = {}) => bridge.start({ parentSessionId, parentToolCallId: "start", profile, task: "Inspect", description: "Inspect", ...options });
    const resume = (sessionId) => bridge.resume({ parentSessionId, parentToolCallId: "resume", sessionId, task: "Continue" });
    const profile = (name, frontmatter) => writeFile(join(dir, "agents", `${name}.md`), `---\n${frontmatter}\n---\nProfile ${name}.\n`);
    return { dir, cwd, faux, parent, start, resume, profile };
  }

  async function completed(execution) {
    const { run } = await bridge.wait((await execution).run.sessionId);
    assert.equal(run.status, "completed", run.error);
    return run;
  }

  test("resume and direct reopen reuse a live parent's extension-only model runtime", async (t) => {
    const { parent, faux, start, resume } = await fixture(t);
    faux.setResponses([answer("First report")]);
    const { sessionId, sessionPath } = await completed(start("explore"));
    const original = getRpcSession(sessionId);
    await original.shutdown();
    faux.setResponses([answer("Continued report")]);
    assert.equal((await completed(resume(sessionId))).result, "Continued report");
    const resumed = getRpcSession(sessionId);
    assert.notEqual(resumed, original);
    assert.equal(resumed.inner.model.id, "parent-only");
    assert.equal(resumed.inner.modelRuntime, parent.inner.modelRuntime);
    await resumed.shutdown();
    const { session: direct } = await startRpcSession(sessionId, sessionPath, undefined);
    assert.equal(direct.inner.modelRuntime, parent.inner.modelRuntime);
    assert.equal(direct.inner.model.id, "parent-only");
  });

  test("pinned read-only parents allow explore but refuse write-capable starts and live or cold resumes", async (t) => {
    const { parent, faux, start, resume } = await fixture(t);
    faux.setResponses([answer("Review report")]);
    const { sessionId, sessionPath } = await completed(start("review"));
    const child = getRpcSession(sessionId);
    assert.ok(child.inner.getActiveToolNames().includes("bash"));
    await setRpcSessionTools(parent.sessionId, parent.sessionFile, ["read", "grep", "find", "ls"]);
    assert.ok(!parent.inner.getActiveToolNames().includes("bash"));
    for (const profile of ["general-purpose", "review"]) {
      await assert.rejects(start(profile), /read-only session cannot start.*explore/);
    }
    const before = await readFile(sessionPath, "utf8");
    await assert.rejects(resume(sessionId), /read-only session cannot resume.*explore/);
    await child.shutdown();
    await assert.rejects(resume(sessionId), /read-only session cannot resume.*explore/);
    assert.equal(await readFile(sessionPath, "utf8"), before);
    faux.setResponses([answer("Exploration report"), answer("Continued exploration")]);
    const explore = await completed(start("explore"));
    await getRpcSession(explore.sessionId).shutdown();
    assert.equal((await completed(resume(explore.sessionId))).result, "Continued exploration");
  });

  test("unpinned read-only defaults and MCP/extension subagent profiles are refused under a read-only parent", async (t) => {
    const { faux, parent, start, resume, profile } = await fixture(t);
    await profile("mcp-reader", "tools: read\nmcp_servers: [docs]");
    await profile("ext-reader", "tools: read\nload_extensions: true");

    // Unpinned parent made read-only via live active tools (as defaultTools produces, with no tool-selection entry).
    parent.inner.setActiveToolsByName(["read", "grep", "find", "ls", "Agent"]);
    await assert.rejects(start("review"), /read-only session cannot start.*explore/);
    await assert.rejects(start("mcp-reader"), /read-only session cannot start.*explore/);
    await assert.rejects(start("ext-reader"), /read-only session cannot start.*explore/);

    // Spawn an extension-enabled child while parent is writable, then make parent read-only and verify cold resume refuses.
    parent.inner.setActiveToolsByName(["read", "bash", "edit", "write", "Agent"]);
    faux.setResponses([answer("Ext report")]);
    const extRun = await completed(start("ext-reader"));
    await getRpcSession(extRun.sessionId).shutdown();
    parent.inner.setActiveToolsByName(["read", "grep", "Agent"]);
    await assert.rejects(resume(extRun.sessionId), /read-only session cannot resume.*explore/);
    assert.equal(getRpcSession(extRun.sessionId), undefined, "refused cold resume must not leave a reopened wrapper behind");

    // Plain read-only explore still succeeds under unpinned read-only parent.
    faux.setResponses([answer("Safe explore")]);
    assert.equal((await completed(start("explore"))).result, "Safe explore");
  });

  test("append children freeze project context across edits and legacy snapshots do not double-load disk context", async (t) => {
    const { cwd, faux, start, resume, profile } = await fixture(t);
    await writeFile(join(cwd, "AGENTS.md"), "INITIAL_CONTEXT_V1");
    await profile("append-freeze", "tools: read");

    const prompts = [];
    const capture = (context) => { prompts.push(getCurrentSystemPrompt(context.messages)); return answer("ok"); };
    faux.setResponses([capture, capture]);
    const { sessionId, sessionPath } = await completed(start("append-freeze"));
    await getRpcSession(sessionId).shutdown();

    // Edit AGENTS.md on disk before reopening: frozen project_context keeps V1 for the existing child.
    await writeFile(join(cwd, "AGENTS.md"), "EDITED_CONTEXT_V2");
    await completed(resume(sessionId));
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /INITIAL_CONTEXT_V1/);
    assert.match(prompts[1], /INITIAL_CONTEXT_V1/);
    assert.doesNotMatch(prompts[1], /EDITED_CONTEXT_V2/);

    // Legacy general-purpose snapshot (no promptMode, old instructions baked into appendSystemPrompt) must not also load V2 from disk.
    await getRpcSession(sessionId).shutdown();
    const entries = (await readFile(sessionPath, "utf8")).trim().split("\n").map(JSON.parse);
    for (const entry of entries) {
      if (entry.customType === "pi-web:subagent") {
        delete entry.data.resourceSnapshot.promptMode;
        entry.data.resourceSnapshot.appendSystemPrompt = ["LEGACY_BAKED_INSTRUCTIONS"];
      }
    }
    await writeFile(sessionPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const { session: legacyChild } = await startRpcSession(sessionId, sessionPath, undefined);
    assert.deepEqual(legacyChild.inner.resourceLoader.getAgentsFiles().agentsFiles, []);
  });

  test("subagent context follows the actual checkout; exact and legacy exact prompts stay isolated", async (t) => {
    const { dir, cwd, faux, start, resume, profile } = await fixture(t);
    await mkdir(join(cwd, ".pi"));
    await writeFile(join(cwd, ".pi", "settings.json"), '{"defaultThinkingLevel":"low"}');
    trustProject(cwd, dir);
    await writeFile(join(dir, "SYSTEM.md"), "GLOBAL_SYSTEM_NOT_ALLOWED");
    await writeFile(join(dir, "APPEND_SYSTEM.md"), "GLOBAL_APPEND_NOT_ALLOWED");
    await writeFile(join(cwd, "CLAUDE.md"), "CHECKOUT_CONTEXT");
    git(cwd, "init", "-q");
    git(cwd, "add", "CLAUDE.md");
    git(cwd, "-c", "user.name=PI Test", "-c", "user.email=test@example.com", "commit", "-qm", "Context fixture");
    await writeFile(join(cwd, "AGENTS.md"), "PARENT_UNCOMMITTED_CONTEXT");
    await Promise.all([
      profile("append", "tools: read"), profile("isolated", "tools: read\nisolation: worktree"),
      profile("chat", "tools: none"), profile("replace", "tools: read\nprompt_mode: replace"),
    ]);
    for (const [name, contextMarker] of [["append", "PARENT_UNCOMMITTED_CONTEXT"], ["isolated", "CHECKOUT_CONTEXT"], ["chat"], ["replace"]]) {
      const prompts = [];
      const respond = (context) => { prompts.push(getCurrentSystemPrompt(context.messages)); return answer("Report"); };
      faux.setResponses([respond, respond]);
      const { sessionId, sessionPath, worktreeCleanup } = await completed(start(name));
      const child = getRpcSession(sessionId);
      if (name === "isolated") {
        assert.notEqual(child.cwd, cwd);
        assert.equal(worktreeCleanup, "removed");
        assert.equal(child.inner.settingsManager.getDefaultThinkingLevel(), "low");
      }
      await child.shutdown();
      if (!contextMarker) {
        // A legacy snapshot may have only the appended parts (with no mode marker either).
        const entries = (await readFile(sessionPath, "utf8")).trim().split("\n").map(JSON.parse);
        for (const entry of entries) if (entry.customType === "pi-web:subagent") {
          delete entry.data.resourceSnapshot.exactSystemPrompt;
          delete entry.data.resourceSnapshot.promptMode;
        }
        await writeFile(sessionPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      }
      await completed(resume(sessionId));
      assert.equal(prompts.length, 2);
      for (const prompt of prompts) {
        if (contextMarker) {
          assert.match(prompt, new RegExp(contextMarker));
          assert.doesNotMatch(prompt, name === "isolated" ? /PARENT_UNCOMMITTED_CONTEXT/ : /CHECKOUT_CONTEXT/);
          assert.match(prompt, new RegExp(`Profile ${name}\\.`));
          assert.doesNotMatch(prompt, /GLOBAL_(SYSTEM|APPEND)_NOT_ALLOWED/);
        } else {
          assert.equal(prompt, `Profile ${name}.`);
        }
      }
    }
  });

  test("inherit_context reaches append and replace-mode children; replace keeps its exact prompt", async (t) => {
    const { faux, start, profile } = await fixture(t);
    await Promise.all([
      profile("inherit-append", "tools: read\ninherit_context: true"),
      profile("inherit-replace", "tools: read\ninherit_context: true\nprompt_mode: replace"),
    ]);
    for (const name of ["inherit-append", "inherit-replace"]) {
      let request;
      faux.setResponses([(context) => {
        const first = context.messages.find((message) => message.role === "user");
        request = { system: getCurrentSystemPrompt(context.messages), task: JSON.stringify(first?.content) };
        return answer("Report");
      }]);
      await completed(start(name));
      // The parent's "Start session" turn is its inherited conversation.
      if (name === "inherit-replace") {
        assert.equal(request.system, `Profile ${name}.`);
        assert.match(request.task, /Inspect[\s\S]*Start session/);
      } else {
        assert.match(request.system, /Start session/);
        assert.doesNotMatch(request.task, /Start session/);
      }
    }
  });

  test("input_files are inlined only for profiles without file-reading tools or under worktree isolation", async (t) => {
    const { cwd, faux, parent, profile } = await fixture(t);
    const bridgeV2 = globalThis[Symbol.for("pi-web.subagent-bridge.v2")];
    await writeFile(join(cwd, "committed.txt"), "HEAD_VERSION", "utf8");
    git(cwd, "init", "-q");
    git(cwd, "add", "committed.txt");
    git(cwd, "-c", "user.name=PI Test", "-c", "user.email=test@example.com", "commit", "-qm", "Base");
    await writeFile(join(cwd, "notes.txt"), "INLINE_SECRET_BODY", "utf8");
    await writeFile(join(cwd, "blob.bin"), Buffer.from([0xc3, 0x28, 0x00]));
    await Promise.all([
      profile("reader", "tools: read"),
      profile("shell-only", "tools: bash"),
      profile("chat-writer", "tools: none"),
    ]);

    const seenPrompts = new Map();
    const firstUserText = (context) => {
      const msg = context.messages.find((m) => m.role === "user");
      return typeof msg?.content === "string"
        ? msg.content
        : msg?.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";
    };

    for (const [key, name, files, extra] of [
      ["reader", "reader", ["notes.txt", "blob.bin"], {}],
      ["shell-only", "shell-only", ["notes.txt"], {}],
      ["chat-writer", "chat-writer", ["notes.txt"], {}],
      ["reader-worktree", "reader", ["notes.txt"], { isolation: "worktree" }],
    ]) {
      faux.setResponses([(context) => { seenPrompts.set(key, firstUserText(context)); return answer("Done"); }]);
      const started = await bridgeV2.start({
        parentSessionId: parent.sessionId, parentToolCallId: `start-${key}`, profile: name,
        task: "Inspect", description: "Inspect", inputFiles: files, ...extra,
      });
      const result = await bridgeV2.result({ parentSessionId: parent.sessionId, sessionId: started.run.sessionId, waitMs: 5000 });
      assert.equal(result.details?.status, "completed", result.text);
    }

    assert.match(seenPrompts.get("reader"), /<input_files>\nRead these files from disk as needed:\n- notes\.txt\n- blob\.bin\n<\/input_files>/);
    assert.doesNotMatch(seenPrompts.get("reader"), /INLINE_SECRET_BODY|<documents>/);
    assert.match(seenPrompts.get("shell-only"), /<input_files>\nRead these files from disk as needed:\n- notes\.txt\n<\/input_files>/);
    assert.doesNotMatch(seenPrompts.get("shell-only"), /INLINE_SECRET_BODY|<documents>/);
    assert.match(seenPrompts.get("chat-writer"), /<documents>\n<document path="notes\.txt">\nINLINE_SECRET_BODY\n<\/document>\n<\/documents>/);
    assert.match(seenPrompts.get("reader-worktree"), /<documents>\n<document path="notes\.txt">\nINLINE_SECRET_BODY\n<\/document>\n<\/documents>/);
  });
}
