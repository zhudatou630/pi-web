import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";
import { Script } from "node:vm";

// === bash-command.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { dispatchBashRun } = await jiti.import("../lib/prompt-run-control.ts");
const { AgentCommandError, EXTENSION_REPORTED_CODE } = await jiti.import("../lib/agent-client.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function find(root, name) {
  if (ts.isVariableDeclaration(root) && root.name.getText(file) === name) return root;
  return ts.forEachChild(root, (child) => find(child, name));
}
function callback(name, bindings) {
  const node = find(file, name);
  const js = ts.transpileModule(`return (${node.initializer.arguments[0].getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
const noop = () => {};
function setup() {
  const ready = Promise.withResolvers();
  const calls = [], restored = [], notices = [];
  const bindings = {
    agentRunningRef: { current: false }, bashRunningRef: { current: false }, bashAbortRequestedRef: { current: false },
    bashRunRef: { current: { id: null, settled: true } }, bashRecoveryIdRef: { current: 0 },
    endedSessionRef: { current: false }, idleMessageReadRef: { current: { dirty: false } }, refreshIdleMessages: noop,
    localAppendSeqRef: { current: 0 },
    sessionIdRef: { current: null }, session: null, ensureNewSession: async () => "new-session",
    ensureEventsConnected: async (sid) => { calls.push(["connect", sid]); await ready.promise; },
    sendAgentCommand: async (sid, command) => calls.push(["send", sid, command]),
    loadSession: async (sid) => calls.push(["load", sid]), promoteNewSession: noop,
    setPendingBash: noop, setBashRunning: noop, dispatchBashRun,
    restoreSubmission: (...args) => restored.push(args), composerDraftKey: "original-draft",
    addNotice: (notice) => notices.push(notice), t: (key) => key, console: { error: noop }, AgentCommandError, EXTENSION_REPORTED_CODE,
  };
  return { bindings, ready, calls, restored, notices, run: () => callback("executeBash", bindings)("pwd", false) };
}

test("busy ! input is explicitly refused with a notice and kept in the original draft", async () => {
  for (const flag of ["agentRunningRef", "bashRunningRef"]) {
    const h = setup();
    h.bindings[flag].current = true;
    await callback("handleSend", h.bindings)("!!pwd");
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.restored, [["!!pwd", undefined, "original-draft"]]);
    assert.deepEqual(h.notices, [{ type: "warning", message: "chat.bashBusy" }]);
  }
});

test("snapshots replace output and an old identical command's late snapshot is ignored", () => {
  let pending = { id: "current", command: "pwd", startedAt: 1, excludeFromContext: false };
  const handle = callback("handleAgentEvent", {
    flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 }, endedSessionRef: { current: false },
    bashRunningRef: { current: true }, bashRunRef: { current: { id: "current", settled: false } }, sessionIdRef: { current: "observed" },
    setPendingBash: (update) => { pending = update(pending); }, stripAnsi: (text) => text,
  });
  handle({ type: "bash_output", id: "current", command: "pwd", startedAt: 2, output: "first" });
  handle({ type: "bash_output", id: "current", command: "pwd", startedAt: 2, output: "second" });
  assert.equal(pending.liveOutput, "second");
  assert.equal(pending.startedAt, 1);
  handle({ type: "bash_output", id: "old", command: "pwd", startedAt: 0, output: "old" });
  assert.equal(pending.liveOutput, "second");
});

test("an idle observer adopts another browser's snapshots and replaces its pending card with persisted history", async () => {
  const delayed = [], history = [];
  let pending = null, running = false, reads = 0, loads = 0, idleRefreshes = 0, serverRunning = true;
  const bindings = {
    sessionIdRef: { current: "observed" }, endedSessionRef: { current: null }, localAppendSeqRef: { current: 0 },
    bashRunningRef: { current: false }, bashRecoveryIdRef: { current: 0 },
    bashRunRef: { current: { id: null, settled: true } },
    idleMessageReadRef: { current: { sid: "observed", dirty: false } },
    refreshIdleMessages: () => { idleRefreshes++; bindings.idleMessageReadRef.current.dirty = false; },
    flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 },
    setBashRunning: (value) => { running = value; },
    setPendingBash: (value) => { pending = typeof value === "function" ? value(pending) : value; },
    stripAnsi: (text) => text, BASH_STATE_RECONCILE_MS: 1000,
    delay: () => new Promise((resolve) => delayed.push(resolve)),
    fetch: async () => { reads++; return { ok: true, json: async () => ({ state: { isBashRunning: serverRunning } }) }; },
    loadSession: async () => { loads++; history.splice(0, history.length, { role: "bashExecution", command: "pwd", output: "persisted output" }); },
  };
  bindings.waitForBashSettlement = callback("waitForBashSettlement", bindings);
  bindings.resumeBash = callback("resumeBash", bindings);
  const handle = callback("handleAgentEvent", bindings);
  const snapshot = { type: "bash_output", id: "other-browser", command: "pwd", startedAt: 10, output: "first" };
  const poll = async () => { assert.ok(delayed.length); delayed.shift()(); await new Promise((resolve) => setImmediate(resolve)); };

  for (const invalid of [{ ...snapshot, id: 1 }, { ...snapshot, output: null }, { ...snapshot, startedAt: "10" }, { ...snapshot, startedAt: NaN }]) handle(invalid);
  assert.equal(running, false);
  handle(snapshot);
  assert.equal(running, true, "a snapshot starts observation even without a local send or remount");
  assert.equal(pending.liveOutput, "first");
  handle({ ...snapshot, output: "second" });
  handle({ ...snapshot, id: "old", output: "wrong command" });
  assert.equal(pending.liveOutput, "second");
  assert.equal(delayed.length, 1, "chunks do not restart the settlement poll");
  await poll();
  assert.equal(reads, 1);
  assert.equal(loads, 0);
  assert.equal(running, true);
  serverRunning = false;
  bindings.idleMessageReadRef.current.dirty = true;
  await poll();
  assert.equal(running, false);
  assert.equal(bindings.bashRunningRef.current, false);
  assert.equal(pending, null);
  assert.deepEqual(history, [{ role: "bashExecution", command: "pwd", output: "persisted output" }]);
  assert.equal(loads, 1);
  assert.equal(idleRefreshes, 1, "idle extension messages deferred during bash are resumed");
  handle({ ...snapshot, output: "late output" });
  assert.equal(pending, null, "late snapshots must not resurrect a settled command");
  assert.equal(delayed.length, 0);
  handle({ ...snapshot, id: "next-command", startedAt: 20, output: "new output" });
  assert.equal(running, true);
  assert.equal(pending.id, "next-command");
  await poll();
  assert.equal(running, false);
  assert.equal(pending, null);
});

for (const oldWait of ["sleeping", "status", "history"]) {
  test(`an observer follows B without seeing idle after A, fencing A's ${oldWait} wait`, async () => {
    const delayed = [], persisted = [], history = [];
    const stale = Promise.withResolvers();
    let pending = null, running = false, serverRunning = true, reads = 0, loads = 0;
    const bindings = {
      sessionIdRef: { current: "observed" }, endedSessionRef: { current: null }, localAppendSeqRef: { current: 0 },
      bashRunningRef: { current: false }, bashRecoveryIdRef: { current: 0 }, bashRunRef: { current: { id: null, settled: true } },
      idleMessageReadRef: { current: { dirty: false } }, refreshIdleMessages: noop,
      flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 },
      setBashRunning: (value) => { running = value; },
      setPendingBash: (value) => { pending = typeof value === "function" ? value(pending) : value; },
      stripAnsi: (text) => text, BASH_STATE_RECONCILE_MS: 1000,
      delay: () => new Promise((resolve) => delayed.push(resolve)),
      fetch: async () => {
        const isBashRunning = serverRunning;
        if (++reads === 1 && oldWait === "status") await stale.promise;
        return { ok: true, json: async () => ({ state: { isBashRunning } }) };
      },
      loadSession: async () => {
        const snapshot = [...persisted];
        if (++loads === 1 && oldWait === "history") await stale.promise;
        history.splice(0, history.length, ...snapshot);
      },
    };
    bindings.waitForBashSettlement = callback("waitForBashSettlement", bindings);
    bindings.resumeBash = callback("resumeBash", bindings);
    const handle = callback("handleAgentEvent", bindings);
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const poll = async () => { assert.ok(delayed.length); delayed.shift()(); await tick(); };
    const snapshot = (id, startedAt, output) => ({ type: "bash_output", id, command: "same command", startedAt, output });

    handle(snapshot("A", 100, "A live"));
    persisted.push({ role: "bashExecution", output: "A result" });
    if (oldWait !== "sleeping") {
      serverRunning = false;
      await poll();
    }
    serverRunning = true; // A's idle interval is over before the observer can settle it.
    const oldGeneration = bindings.bashRecoveryIdRef.current;
    handle(snapshot("B", 200, "B live"));
    assert.equal(pending.id, "B");
    assert.equal(pending.liveOutput, "B live");
    assert.equal(pending.startedAt, 200, "B has its own card identity, not A's start time");
    assert.ok(bindings.bashRecoveryIdRef.current > oldGeneration);
    if (oldWait === "sleeping") await poll();
    else { stale.resolve(); await tick(); }
    assert.equal(pending.id, "B", "A's late status/read must not clear B");
    assert.equal(running, true);
    assert.deepEqual(history, persisted, "A's result is shown through persisted history while B runs");
    handle(snapshot("A", 100, "late A"));
    handle(snapshot("B", 200, "B later"));
    assert.equal(pending.liveOutput, "B later");
    assert.equal(delayed.length, 1, "only B's settlement loop remains active");
    await poll(); // Still busy, but now it is B, not A.
    assert.equal(pending.id, "B");
    persisted.push({ role: "bashExecution", output: "B result" });
    serverRunning = false;
    await poll();
    assert.equal(pending, null);
    assert.equal(running, false);
    assert.deepEqual(history, persisted);
    handle(snapshot("A", 100, "very late A"));
    handle(snapshot("B", 200, "late B"));
    assert.equal(pending, null, "neither finished command can be resurrected");
  });
}

test("a local A response cannot settle or clear a newer observed B", async () => {
  const h = setup();
  const response = Promise.withResolvers();
  let pending = null, running = false;
  Object.assign(h.bindings, {
    sessionIdRef: { current: "new-session" },
    sendAgentCommand: async () => response.promise,
    setPendingBash: (value) => { pending = typeof value === "function" ? value(pending) : value; },
    setBashRunning: (value) => { running = value; },
    flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 }, stripAnsi: (text) => text,
    waitForBashSettlement: () => { h.bindings.bashRecoveryIdRef.current++; },
  });
  h.ready.resolve();
  const sending = h.run();
  await new Promise((resolve) => setImmediate(resolve));
  const handle = callback("handleAgentEvent", h.bindings);
  const id = h.bindings.bashRunRef.current.id;
  handle({ type: "bash_output", id, command: "pwd", startedAt: 100, output: "A" });
  handle({ type: "bash_output", id: "B", command: "pwd", startedAt: 200, output: "B" });
  assert.equal(pending.id, "B");
  response.resolve();
  await sending;
  assert.equal(pending.id, "B");
  assert.equal(running, true);
  assert.equal(h.bindings.bashRunRef.current.settled, false);
});

test("a first ! command waits for SSE, and Stop during connection restores without sending", async () => {
  for (const stop of [false, true]) {
    const h = setup();
    const running = h.run();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.calls, [["connect", "new-session"]]);
    h.bindings.bashAbortRequestedRef.current = stop;
    h.ready.resolve();
    await running;
    assert.equal(h.calls.some((call) => call[0] === "send"), !stop);
    assert.deepEqual(h.restored, stop ? [["!pwd", undefined, "original-draft"]] : []);
  }
});

test("an SSE failure refuses the command rather than stranding an extension dialog", async () => {
  const h = setup();
  const running = h.run();
  h.ready.reject(new Error("connection failed"));
  await running;
  assert.equal(h.calls.some((call) => call[0] === "send"), false);
  assert.equal(h.notices.length, 1);
  assert.deepEqual(h.restored, [["!pwd", undefined, "original-draft"]]);
});

test("a handler error already reported by the runner only restores the draft", async () => {
  const h = setup();
  h.ready.resolve();
  h.bindings.sendAgentCommand = async () => { throw new AgentCommandError("hook failed", 500, EXTENSION_REPORTED_CODE); };
  await h.run();
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.restored, [["!pwd", undefined, "original-draft"]]);
});
}

// === client-runtime.test.mjs ===
{
const { applyToolClockEvent, endedToolClocks } = await createJiti(import.meta.url).import("../lib/tool-clock.ts");
const { toolPresentation } = await createJiti(import.meta.url).import("../lib/tool-names.ts");

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
function evaluate(code, bindings, result = "") {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), `${js}\n${result}`)(...Object.values(bindings));
}
const noop = () => {};
const ref = (current) => ({ current });
const useCallback = (fn) => fn;

function uiHarness() {
  let dialogs = [];
  let panels = [];
  let clocks = new Map();
  const bindings = {
    useCallback, t: (key) => key, isBlockingExtensionUiRequest: () => false, addNotice: noop,
    onAttentionNeeded: noop, opts: {},
    setExtensionDialogs: (update) => { dialogs = update(dialogs); },
    setExtensionCustomUis: (update) => { panels = update(panels); },
    sessionIdRef: ref("session"), loadSession: noop, dispatch: noop,
    cancelEventStreamGrace: noop, sdkAgentActiveRef: ref(false), rpcPromptPendingRef: ref(false),
    agentRunningRef: ref(false), setAgentRunning: noop, setAgentPhase: noop, setRetryInfo: noop, handshakePhase: noop,
    promptRunIdRef: ref(0),
    setToolClocks: (update) => { clocks = typeof update === "function" ? update(clocks) : update; },
    applyToolClockEvent, endedToolClocks, toolPresentation, setActiveToolResults: noop, onToolEnd: noop,
    pendingToolProgressRef: ref(new Map()),
  };
  const request = evaluate(between("  const handleExtensionUiRequest", "  const flushStreamDeltas"), bindings, "return handleExtensionUiRequest;");
  const event = (event) => evaluate(`switch (event.type) { ${between('      case "connected":', '      case "agent_start":')} ${between('      case "tool_execution_start":', '      case "queue_update":')} ${between('      case "extension_ui_closed":', '\n    }\n  }, [addNotice, opts.chatInputRef, applyContextUsage')} }`, { ...bindings, event });
  return { request, event, bindings, dialogs: () => dialogs, panels: () => panels, clocks: () => clocks };
}

test("tool events freeze SDK durations until results arrive and reconnect replays only running clocks", (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const ui = uiHarness();
  ui.event({ type: "tool_execution_start", toolCallId: "first", toolName: "bash" });
  now = 6000;
  ui.event({ type: "tool_execution_start", toolCallId: "second", toolName: "read" });
  ui.event({ type: "tool_execution_end", toolCallId: "second", toolName: "read", durationMs: 1200 });
  assert.deepEqual([...ui.clocks()], [["first", { startedAt: 1000 }], ["second", { durationMs: 1200 }]]);
  ui.event({ type: "connected", isStreaming: true });
  assert.deepEqual([...ui.clocks()], [["second", { durationMs: 1200 }]]);
  now = 50000;
  ui.event({ type: "tool_execution_start", toolCallId: "first", toolName: "bash", elapsedMs: 37400 });
  assert.deepEqual(ui.clocks().get("first"), { startedAt: 12600 });
});

test("custom panels queue by id, update in place, and closing any id removes only that request", () => {
  const ui = uiHarness();
  const first = { method: "custom", id: "a", lines: ["first"] };
  const second = { method: "custom", id: "b", lines: ["second"] };
  ui.request(first);
  ui.request(second);
  const update = { ...second, lines: ["updated"] };
  ui.request(update);
  assert.deepEqual(ui.panels(), [first, update]);
  ui.request({ ...second, closed: true });
  assert.deepEqual(ui.panels(), [first]);
  ui.event({ type: "extension_ui_closed", id: "a" });
  assert.deepEqual(ui.panels(), []);
});

test("reconnect drops closed requests but retains live dialog objects and FIFO order on replay", () => {
  const ui = uiHarness();
  const stale = { method: "input", id: "stale" };
  const live = { method: "input", id: "live", prefill: "original" };
  ui.request(stale);
  ui.request(live);
  ui.request({ method: "custom", id: "stale-panel" });
  ui.request({ method: "custom", id: "live-panel" });
  ui.event({ type: "connected", isStreaming: false, pendingExtensionUiIds: ["live", "live-panel"] });
  assert.equal(ui.dialogs()[0], live);
  ui.request({ ...live, prefill: "must not reset input" });
  assert.equal(ui.dialogs()[0], live);
  assert.equal(ui.dialogs().length, 1);
  assert.deepEqual(ui.panels().map((panel) => panel.id), ["live-panel"]);
  ui.event({ type: "connected", isStreaming: false }); // Older server: leave live requests alone.
  assert.equal(ui.dialogs()[0], live);
  ui.event({ type: "connected", isStreaming: false, pendingExtensionUiIds: [] });
  assert.deepEqual(ui.dialogs(), []);
  assert.deepEqual(ui.panels(), []);
});

test("both navigation callers block busy sessions and only switch after successful navigation", async () => {
  const calls = [];
  let result = {};
  const bindings = {
    useCallback, endedSessionRef: ref(null), bashRunningRef: ref(false), agentRunningRef: ref(false), sessionRunningRef: ref(false),
    isCompacting: false, navigationPendingRef: ref(false), idleMessageReadRef: ref({ dirty: false }), refreshIdleMessages: noop, historyBranchRef: ref(0), handleNavigateRef: ref(null), sessionIdRef: ref("session"), sessionHookMountedRef: ref(true),
    sendAgentCommand: async () => { calls.push("navigate"); if (result instanceof Error) throw result; return result; },
    setActiveLeafId: (id) => calls.push(["leaf", id]), loadContext: async () => { calls.push("context"); return {}; },
    addNotice: () => calls.push("error"),
  };
  const code = between("  const handleLeafChange", "  const handleModelChange");
  const make = () => evaluate(code, bindings, "return [handleLeafChange, handleNavigate];");
  for (const flag of ["bashRunningRef", "agentRunningRef", "sessionRunningRef", "isCompacting"]) {
    if (flag === "isCompacting") bindings[flag] = true;
    else bindings[flag].current = true;
    for (const navigate of make()) assert.equal(await navigate("leaf"), false);
    assert.deepEqual(calls, []);
    assert.equal(bindings.historyBranchRef.current, 0);
    if (flag === "isCompacting") bindings[flag] = false;
    else bindings[flag].current = false;
  }
  const [navigate, alias] = make();
  assert.equal(navigate, alias);
  for (const outcome of [new Error("server refused"), { cancelled: true }, { aborted: true }]) {
    result = outcome;
    assert.equal(await navigate("leaf"), false);
    assert.ok(!calls.includes("context"));
    assert.ok(!calls.some(Array.isArray));
    calls.length = 0;
  }
  result = {};
  const branch = bindings.historyBranchRef.current;
  assert.equal(await navigate("leaf"), true);
  assert.equal(bindings.historyBranchRef.current, branch + 1);
  assert.deepEqual(calls, ["navigate", ["leaf", "leaf"], "context"]);
  for (const stale of ["session", "unmount", "no-context", "no-session", "concurrent"]) {
    calls.length = 0;
    bindings.sessionIdRef.current = stale === "no-session" ? null : "session";
    bindings.sessionHookMountedRef.current = stale !== "unmount";
    bindings.navigationPendingRef.current = stale === "concurrent";
    bindings.sendAgentCommand = async () => {
      calls.push("navigate");
      if (stale === "session") bindings.sessionIdRef.current = "other";
      return {};
    };
    bindings.loadContext = async () => undefined;
    assert.equal(await make()[0]("leaf"), false, stale);
    if (stale !== "no-context") assert.ok(!calls.some(Array.isArray), stale);
  }
});

test("context usage fences applied replies, not failed newer requests, and checks session/run/mount", () => {
  const values = [];
  const bindings = {
    useCallback, sessionHookMountedRef: ref(true), sessionIdRef: ref("session"), promptRunIdRef: ref(1),
    contextUsageAppliedIdRef: ref(0), keepContextUsage: (_prev, next) => next,
    setContextUsage: (update) => values.push(update(null)),
  };
  const apply = evaluate(between("  const applyContextUsage", "  const loadSession"), bindings, "return applyContextUsage;");
  apply(undefined, "session", 1, 2); // Newer non-usage/failed reply must not fence a good older one.
  apply({ tokens: 10 }, "session", 1, 1);
  apply({ tokens: 30 }, "session", 1, 3);
  apply({ tokens: 20 }, "session", 1, 2);
  apply({ tokens: 40 }, "other-session", 1, 4);
  apply({ tokens: 50 }, "session", 0, 5);
  bindings.sessionHookMountedRef.current = false;
  apply({ tokens: 60 }, "session", 1, 6);
  bindings.sessionHookMountedRef.current = true;
  bindings.contextUsageAppliedIdRef.current = 6; // mount invalidates all earlier reads
  apply({ tokens: 60 }, "session", 1, 6);
  assert.deepEqual(values, [{ tokens: 10 }, { tokens: 30 }]);
  assert.match(source, /contextUsageAppliedIdRef\.current = \+\+contextUsageRequestIdRef\.current/);
  const messageEnd = between('      case "message_end":', '      case "tool_execution_start":');
  assert.doesNotMatch(messageEnd, /fetch\(/, "assistant usage must not add GET requests");
});

test("SSE run starts fence external runs without changing the local prompt's run id", () => {
  const ui = uiHarness();
  const code = `switch ("agent_start") { ${between('      case "agent_start":', '      case "agent_end":')} }`;
  ui.bindings.rpcPromptPendingRef.current = true;
  evaluate(code, ui.bindings);
  assert.equal(ui.bindings.promptRunIdRef.current, 0);
  ui.bindings.rpcPromptPendingRef.current = false;
  evaluate(code, ui.bindings);
  assert.equal(ui.bindings.promptRunIdRef.current, 1);
  ui.bindings.sdkAgentActiveRef.current = false;
  ui.event({ type: "connected", isStreaming: true });
  assert.equal(ui.bindings.promptRunIdRef.current, 2);
  ui.event({ type: "connected", isStreaming: true });
  assert.equal(ui.bindings.promptRunIdRef.current, 2, "reconnect to the same active run is not a new run");
});

for (const outcome of ["busy", "idle", "run", "session", "unmount", "remount", "http", "network"]) {
  test(`reconcile uses lightweight status and refreshes the prompt only after settling: ${outcome}`, async () => {
    const urls = [];
    const prompts = [];
    let settled = 0;
    const bindings = {
      useCallback, agentRunningRef: ref(true), sessionIdRef: ref("session"), promptRunIdRef: ref(1),
      contextUsageRequestIdRef: ref(0), sessionHookMountIdRef: ref(1), sessionHookMountedRef: ref(true),
      setIsCompacting: noop, setQueuedMessages: noop, normalizeQueuedMessages: noop,
      setAutoCompactionEnabled: noop, applyContextUsage: noop,
      setSystemPrompt: (prompt) => prompts.push(prompt),
      finishPromptWithoutStream: async () => { settled++; bindings.agentRunningRef.current = false; },
      fetch: async (url) => {
        urls.push(url);
        if (urls.length === 1) return { ok: true, json: async () => ({ running: true, state: { isStreaming: outcome === "busy" } }) };
        assert.equal(settled, 1, "full prompt reads must not delay UI settlement");
        if (outcome === "run") bindings.promptRunIdRef.current++;
        if (outcome === "session") bindings.sessionIdRef.current = "other";
        if (outcome === "unmount") bindings.sessionHookMountedRef.current = false;
        if (outcome === "remount") bindings.sessionHookMountIdRef.current++;
        if (outcome === "network") throw new Error("offline");
        return { ok: outcome !== "http", json: async () => ({ state: { systemPrompt: "fresh prompt" } }) };
      },
    };
    const reconcile = evaluate(between("  const reconcileAgentState", "  // Recovery net"), bindings, "return reconcileAgentState;");
    await reconcile("session");
    assert.deepEqual(urls, outcome === "busy"
      ? ["/api/agent/session?systemPrompt=0"]
      : ["/api/agent/session?systemPrompt=0", "/api/agent/session"]);
    assert.deepEqual(prompts, outcome === "idle" ? ["fresh prompt"] : []);
    assert.equal(settled, outcome === "busy" ? 0 : 1);
  });
}

test("agent_end ignores late state reads across run/session/unmount/remount boundaries", async () => {
  const code = between('      case "agent_end":', '      case "agent_settled":');
  for (const stale of ["run", "session", "unmount", "remount", "http"]) {
    let finish;
    const writes = [];
    const bindings = {
      agentRunningRef: ref(true), setAgentPhase: noop, setRetryInfo: noop, dispatch: noop,
      sessionIdRef: ref("session"), promptRunIdRef: ref(1), contextUsageRequestIdRef: ref(0),
      sessionHookMountIdRef: ref(1), sessionHookMountedRef: ref(true), loadSession: noop,
      fetch: () => new Promise((resolve) => { finish = resolve; }),
      applyContextUsage: () => writes.push("usage"), setSystemPrompt: () => writes.push("prompt"),
      setQueuedMessages: () => writes.push("queue"), normalizeQueuedMessages: noop,
    };
    evaluate(`switch ("agent_end") { ${code} }`, bindings);
    if (stale === "run") bindings.promptRunIdRef.current++;
    if (stale === "session") bindings.sessionIdRef.current = "other";
    if (stale === "unmount") bindings.sessionHookMountedRef.current = false;
    if (stale === "remount") bindings.sessionHookMountIdRef.current++;
    finish({ ok: stale !== "http", json: async () => ({ state: { contextUsage: {}, systemPrompt: "old" } }) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [], stale);
  }
});

function eventStreamGraceHarness(t, loadSession = noop) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bindings = {
    useCallback, sessionHookMountedRef: ref(true), visiblePaneRef: ref(false), sessionIdRef: ref("session"),
    eventStreamGraceTimerRef: ref(null), eventStreamGraceGenerationRef: ref(0), eventStreamGraceActiveRef: ref(false),
    sdkAgentActiveRef: ref(false), rpcPromptPendingRef: ref(false), agentRunningRef: ref(false),
    setAgentRunning: noop, setAgentPhase: noop, setIsCompacting: noop,
    toolProgressFrameRef: ref(null), pendingToolProgressRef: ref(new Map()),
    streamDeltaFrameRef: ref(null), pendingStreamDeltasRef: ref([]), bashRecoveryIdRef: ref(0),
    promptRunIdRef: ref(1), optimisticUserMessageKeyRef: ref(null),
    recoverUnconfirmedPrompt: noop, loadSession, settleUiStage: noop, notifyPromptStage: noop, onAgentEnd: noop,
    EVENT_STREAM_IDLE_GRACE_MS: 30_000, PROMPT_SETTLE_POLL_MS: 600,
    setTimeout: t.mock.fn(setTimeout), clearTimeout,
    fetch: t.mock.fn(async () => { throw new Error("offline"); }), closeEvents: t.mock.fn(),
  };
  bindings.cancelEventStreamGrace = evaluate(between("  const cancelEventStreamGrace", "  const closeEvents"), bindings, "return cancelEventStreamGrace;");
  bindings.scheduleEventStreamClose = evaluate(between("  const scheduleEventStreamClose", "  const recoverUnconfirmedPrompt"), bindings, "return scheduleEventStreamClose;");
  const finish = evaluate(between("  const finishPromptWithoutStream", "  const waitForPromptSettlement"), bindings, "return finishPromptWithoutStream;");
  const unmount = evaluate(between("    return () => {\n      sessionHookMountedRef.current = false;", "    // eslint-disable-next-line react-hooks/exhaustive-deps\n  }, []);"), bindings);
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { bindings, finish, unmount, advance };
}

for (const fails of [false, true]) {
  test(`late prompt history ${fails ? "failure" : "success"} after unmount cannot restart grace timers or polling`, async (t) => {
    const history = Promise.withResolvers();
    const enteredHistory = Promise.withResolvers();
    const f = eventStreamGraceHarness(t, () => { enteredHistory.resolve(); return history.promise; });
    const pending = f.finish("session", 1);
    const settled = fails ? assert.rejects(pending, /history failed/) : pending;
    await enteredHistory.promise;
    f.unmount();
    if (fails) history.reject(new Error("history failed"));
    else history.resolve();
    await settled;
    assert.equal(f.bindings.setTimeout.mock.callCount(), 0);
    assert.equal(f.bindings.eventStreamGraceTimerRef.current, null);
    assert.equal(f.bindings.eventStreamGraceActiveRef.current, false);
    await f.advance(30_000);
    await f.advance(600);
    assert.equal(f.bindings.fetch.mock.callCount(), 0);
  });
}

test("mounted grace retries server failures every 600ms, but unmount cancels the retry", async (t) => {
  const f = eventStreamGraceHarness(t);
  f.bindings.scheduleEventStreamClose("session");
  await f.advance(30_000);
  await f.advance(600);
  assert.equal(f.bindings.fetch.mock.callCount(), 2);
  assert.deepEqual(f.bindings.setTimeout.mock.calls.map(({ arguments: args }) => args[1]), [30_000, 600, 600]);
  f.unmount();
  await f.advance(30_000);
  assert.equal(f.bindings.fetch.mock.callCount(), 2);
  assert.equal(f.bindings.setTimeout.mock.callCount(), 3);
  assert.equal(f.bindings.eventStreamGraceTimerRef.current, null);
});

for (const outcome of ["network", "http", "compacting", "children", "idle", "streaming"]) {
  test(`in-flight grace ${outcome} response after unmount cannot retry or revive the stream`, async (t) => {
    const f = eventStreamGraceHarness(t);
    const response = Promise.withResolvers();
    f.bindings.fetch.mock.mockImplementation(() => response.promise);
    f.bindings.scheduleEventStreamClose("session");
    await f.advance(30_000);
    f.unmount();
    if (outcome === "network") response.reject(new Error("offline"));
    else response.resolve({ ok: outcome !== "http", status: 503, json: async () => ({
      running: outcome !== "idle", state: { isCompacting: outcome === "compacting", subagentsActive: outcome === "children", isStreaming: outcome === "streaming" },
    }) });
    await f.advance(600);
    await f.advance(30_000);
    assert.equal(f.bindings.fetch.mock.callCount(), 1);
    assert.equal(f.bindings.setTimeout.mock.callCount(), 1);
    assert.equal(f.bindings.eventStreamGraceTimerRef.current, null);
    assert.equal(f.bindings.eventStreamGraceActiveRef.current, false);
    assert.equal(f.bindings.agentRunningRef.current, false);
    assert.equal(f.bindings.closeEvents.mock.callCount(), 1, "only cleanup closes the stream");
  });
}

test("a running catch-all tool keeps its title as the live step label", () => {
  const ui = uiHarness();
  let phase = null;
  ui.bindings.setAgentPhase = (update) => { phase = update(phase); };
  ui.event({ type: "tool_execution_start", toolCallId: "a", toolName: "agy_tool", args: { title: "pi agent: review", kind: "other" } });
  ui.event({ type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: { command: "ls" } });
  assert.deepEqual(phase.tools.map((tool) => tool.label), ["pi agent: review", "bash"]);
  // reconnect: the handshake lists the tool without a label, then the start is replayed
  phase = { kind: "running_tools", tools: [{ id: "a", name: "agy_tool" }] };
  ui.event({ type: "tool_execution_start", toolCallId: "a", toolName: "agy_tool", args: { title: "pi agent: review", kind: "other" } });
  assert.deepEqual(phase.tools, [{ id: "a", name: "agy_tool", label: "pi agent: review" }]);
});
}

// === compact-command.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { recalledQueuedPrompts } = await jiti.import("../lib/queued-messages.ts");
const { mergeRecalledPromptTexts } = await jiti.import("../lib/draft-store.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function callback(name, bindings) {
  const node = find(file, (n) => ts.isVariableDeclaration(n) && n.name.getText(file) === name);
  assert.ok(node, name);
  const js = ts.transpileModule(`return (${node.initializer.arguments[0].getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
const noop = () => {};
function setup() {
  const calls = [], notices = [], restored = [], timers = [];
  const request = Promise.withResolvers();
  let compacting = false;
  const bindings = {
    sessionIdRef: { current: "scratch" }, isCompacting: false,
    setIsCompacting: (value) => { compacting = value; },
    setCompactError: (value) => calls.push(["error", value]), setCompactResult: noop,
    sendAgentCommand: async (_sid, command) => { calls.push(command); return request.promise; },
    loadSession: async (...args) => { assert.deepEqual(args, ["scratch"], "background refresh must keep the composer mounted"); calls.push("reload"); }, promoteNewSession: () => calls.push("promote"),
    readCompactResult: (value) => value, composerDraftKey: "sending-draft",
    restoreSubmission: (...args) => restored.push(args), addNotice: (notice) => notices.push(notice),
    setTimeout: (fn) => timers.push(fn),
  };
  bindings.handleCompact = callback("handleCompact", bindings);
  return { bindings, request, calls, notices, restored, timers, compacting: () => compacting };
}

test("/compact detaches the whole request, leaving the composer and Stop usable", async () => {
  const h = setup();
  const command = callback("handleBuiltinSlashCommand", h.bindings);
  const result = await Promise.race([command("/compact keep decisions"), new Promise((_, reject) => setTimeout(() => reject(new Error("blocked by compaction POST")), 100))]);
  assert.deepEqual(result, { handled: true, action: "compact" });
  assert.equal(h.compacting(), true);
  assert.deepEqual(h.calls.find((call) => call?.type === "compact"), { type: "compact", customInstructions: "keep decisions" });
  assert.deepEqual(h.notices, [], "the compact result banner owns feedback, not a premature success notice");
  h.request.resolve({ tokensBefore: 10 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.compacting(), false);
  assert.ok(h.calls.includes("reload"));
  assert.ok(h.calls.includes("promote"));
});

test("detached compact failure restores the original command after its caller clears input", async () => {
  const h = setup();
  const compact = h.bindings.handleCompact({ customInstructions: "keep decisions", restoreCommand: "/compact keep decisions" });
  h.request.reject(new Error("summary failed")); await compact;
  assert.deepEqual(h.restored, []);
  for (const fn of h.timers) fn();
  assert.deepEqual(h.restored, [["/compact keep decisions", undefined, "sending-draft"]]);
  assert.equal(h.compacting(), false);
});

test("Recall and Stop share text/image restoration into the originating draft", () => {
  const h = setup();
  const restore = callback("restoreRecalledQueue", { ...h.bindings, recalledQueuedPrompts, mergeRecalledPromptTexts });
  const image = { data: "aW1hZ2U=", mimeType: "image/png" };
  restore({ steering: [{ text: "first", images: [image] }], followUp: [{ text: "second", images: [] }] });
  assert.deepEqual(h.restored, [["first\n\nsecond", [{ ...image, previewUrl: "" }], "sending-draft"]]);
});
}

// === model-loading.test.mjs ===
{
const { missingCwdFromBody } = await createJiti(import.meta.url).import("../lib/missing-cwd.ts");

const source = ts.createSourceFile(
  "useAgentSession.ts",
  await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const nodes = [];
function visit(node) {
  nodes.push(node);
  ts.forEachChild(node, visit);
}
visit(source);
const loader = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "loadModels");
const defaultModelResolver = nodes.find((node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === "getDefaultDisplayModel");
const defaultThinkingResolver = nodes.find((node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === "resolveDefaultThinkingLevel");
const schedule = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "MODELS_RETRY_DELAYS_MS");
const effect = nodes.find((node) => ts.isCallExpression(node)
  && node.expression.getText(source) === "useEffect"
  && node.arguments[1]?.getText(source) === "[loadModels, modelsRefreshKey, draftVisible]");
const retry = effect.arguments[0].body.statements
  .filter(ts.isExpressionStatement)
  .map((statement) => statement.expression)
  .find(ts.isCallExpression);
function script(text) {
  return new Script(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);
}
const loadScript = script(`(${loader.initializer.arguments[0].getText(source)})`);
const defaultModelResolverScript = script(defaultModelResolver.getText(source));
const defaultThinkingResolverScript = script(defaultThinkingResolver.getText(source));
const retryScript = script(retry.getText(source));

function setup(fetchImpl) {
  const writes = [];
  const delays = [];
  const context = {
    Error, DOMException, missingCwdFromBody,
    controller: new AbortController(),
    newSessionCwd: "/project", session: null, isNew: true,
    modelsUrl: "/api/models?cwd=%2Fproject",
    modelsRefreshKey: 0,
    modelsRefreshKeyRef: { current: 0 },
    force: false,
    sessionIdRef: { current: null }, thinkingLevelOverrideRef: { current: null }, newSessionModelOverrideRef: { current: null },
    clampThinkingLevelTo: (_available, level) => level,
    fetch: fetchImpl,
    loadModelsWithClientCache: async (_key, load) => load(),
    MODELS_RETRY_DELAYS_MS: script(schedule.initializer.getText(source)).runInNewContext(),
    delay: async (ms) => { delays.push(ms); },
  };
  defaultModelResolverScript.runInNewContext(context);
  defaultThinkingResolverScript.runInNewContext(context);
  for (const name of ["ModelsMissingCwd", "ModelError", "ModelNames", "ModelScopeWarnings", "ModelThinkingLevels", "ModelThinkingLevelMaps", "ModelThinkingLevelPins", "ModelDefaultThinkingLevel", "RememberedThinkingLevels", "ModelList", "ProviderNames", "AllModelList", "NewSessionDefaultModel", "NewSessionModel", "PendingModel", "ThinkingLevel"]) {
    context[`set${name}`] = (value) => writes.push([name, value]);
  }
  context.loadModels = loadScript.runInNewContext(context);
  return { context, writes, delays, run: () => retryScript.runInNewContext(context) };
}

test("model-load failures stay visible through bounded retries and clear on recovery", async () => {
  for (const [fetchImpl, expected] of [
    [async () => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
    [async () => Response.json({ error: "Access denied" }, { status: 403 }), "Access denied"],
    [async () => new Response("Unavailable", { status: 503 }), "Failed to load models (HTTP 503)"],
    [async () => ({ ok: true, json: async () => { throw new SyntaxError("Invalid JSON"); } }), "Invalid JSON"],
  ]) {
    const state = setup(fetchImpl);
    await state.run();
    assert.deepEqual(state.delays, [2_000, 5_000, 10_000]);
    assert.deepEqual(state.writes.filter(([name]) => name === "ModelError"), Array.from({ length: 4 }, () => ["ModelError", expected]));
  }

  let attempts = 0;
  const recovered = setup(async () => {
    if (++attempts === 1) throw new TypeError("Failed to fetch");
    return Response.json({
      models: { "custom:test": "Test" },
      modelList: [{ provider: "custom", id: "test", name: "Test" }],
      defaultModel: { provider: "custom", modelId: "test" },
      providerNames: { custom: "Custom Gateway" },
      thinkingLevelPins: { "custom/test": "high" },
    });
  });
  await recovered.run();
  assert.equal(attempts, 2);
  assert.deepEqual(recovered.delays, [2_000]);
  assert.deepEqual(recovered.writes.filter(([name]) => name === "ModelError"), [["ModelError", "Failed to fetch"], ["ModelError", null]]);
  assert.ok(recovered.writes.some(([name, value]) => name === "ProviderNames" && value.custom === "Custom Gateway"));
  assert.ok(recovered.writes.some(([name, value]) => name === "ModelList" && value[0].id === "test"));
  assert.ok(recovered.writes.some(([name, value]) => name === "NewSessionDefaultModel" && value.modelId === "test"));
  assert.ok(recovered.writes.some(([name, value]) => name === "ThinkingLevel" && value === "high"));
});

test("missing folders use their own banner state, not a model error", async () => {
  const state = setup(async () => Response.json({ error: "Gone", reason: "cwd-missing", cwd: "/removed" }, { status: 400 }));
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelsMissingCwd" && value === "/removed"));
  assert.ok(state.writes.filter(([name]) => name === "ModelError").every(([, value]) => value === null));
  state.context.fetch = async () => Response.json({ models: {}, modelList: [] });
  state.writes.length = 0;
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelsMissingCwd" && value === null));
  assert.ok(!state.writes.some(([name]) => name === "PromptMissingCwd"));
});

test("a successful repo fallback loads models and shows the missing-folder banner", async () => {
  const state = setup(async () => Response.json({
    models: { "custom:test": "Test" }, modelList: [{ provider: "custom", id: "test", name: "Test" }], missingCwd: "/removed",
  }));
  await state.run();
  assert.deepEqual(state.writes.filter(([name]) => name === "ModelsMissingCwd"), [["ModelsMissingCwd", "/removed"]]);
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0].id === "test"));
  assert.deepEqual(state.delays, []);
});

test("non-empty project model scopes reset unavailable overrides; empty/failed loads preserve them", async () => {
  const selected = { provider: "old", modelId: "shared-id" };
  for (const [modelList, reset, allModelList] of [
    [[{ provider: "new", id: "shared-id" }], true], // Same id, different provider is unavailable.
    [[{ provider: "old", id: "shared-id" }], false],
    // Outside the enabledModels scope but available (e.g. the saved default): it stays.
    [[{ provider: "new", id: "shared-id" }], false, [{ provider: "new", id: "shared-id" }, { provider: "old", id: "shared-id" }]],
    [[], false],
    [undefined, false],
  ]) {
    const state = setup(async () => Response.json({
      models: {}, modelList, allModelList,
      defaultModel: { provider: "new", modelId: "shared-id" },
      defaultThinkingLevel: "medium",
    }));
    state.context.newSessionModelOverrideRef.current = selected;
    await state.run();
    assert.equal(state.context.newSessionModelOverrideRef.current, reset ? null : selected);
    assert.equal(state.writes.some(([name]) => name === "NewSessionModel"), reset);
    assert.equal(state.writes.some(([name]) => name === "PendingModel"), reset);
    if (reset) assert.ok(state.writes.some(([name, value]) => name === "ThinkingLevel" && value === "medium"));
  }
  const failed = setup(async () => { throw new Error("offline"); });
  failed.context.newSessionModelOverrideRef.current = selected;
  await failed.run();
  assert.equal(failed.context.newSessionModelOverrideRef.current, selected);
  assert.ok(!failed.writes.some(([name]) => name === "NewSessionModel"));
});

test("cancelling model loads prevents state writes and further retries", async () => {
  for (const status of [200, 403]) {
    const reading = Promise.withResolvers();
    const finishReading = Promise.withResolvers();
    const state = setup(async () => ({
      ok: status === 200, status,
      json: async () => {
        reading.resolve();
        await finishReading.promise;
        return status === 200 ? { models: {}, modelList: [] } : { error: "Access denied" };
      },
    }));
    const completed = state.run();
    await reading.promise;
    state.context.controller.abort();
    finishReading.resolve();
    await completed;
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.delays, []);
  }

  const late = setup(async () => ({
    ok: true,
    json: async () => {
      late.context.controller.abort();
      return { models: {}, modelList: [] };
    },
  }));
  await late.run();
  assert.deepEqual(late.writes, []);

  let attempts = 0;
  const waiting = setup(async () => { attempts++; throw new TypeError("Failed to fetch"); });
  waiting.context.delay = async () => waiting.context.controller.abort();
  await waiting.run();
  assert.equal(attempts, 1);
});
}

// === model-switching.test.mjs ===
{
const { mergeLoadedHistory } = await createJiti(import.meta.url).import("../lib/chat-history-merge.ts");

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

const file = ts.createSourceFile("hook.ts", source, ts.ScriptTarget.Latest, true);
function callback(name, scope) {
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  return new Function("scope", `with(scope) { return ${ts.transpileModule(`(${find(file).getText(file)})`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText} }`)(scope);
}
const compile = (scope) => callback("handleModelChange", scope);
for (const busy of ["agent", "bash", "idle"]) for (const fails of [false, true]) {
  test(`${busy} model switch ${fails ? "recovers a lost response" : "syncs the effective choice"} without replacing live history`, async () => {
    const calls = [], selected = { provider: "faux", id: "new", thinkingLevel: "off" };
    const scope = {
      isNew: false, endedSessionRef: { current: null }, sessionIdRef: { current: "s" }, sessionHookMountedRef: { current: true }, modelSwitchPendingRef: { current: false }, modelSelectionVersionRef: { current: 0 },
      agentRunningRef: { current: busy === "agent" }, bashRunningRef: { current: busy === "bash" }, currentModelOverride: null,
      setCurrentModelOverride: (v) => calls.push(["model", v]), setModelSwitching() {}, setThinkingLevel: (v) => calls.push(["level", v]),
      loadSession: async () => calls.push(["reload"]), addNotice: (v) => calls.push(["notice", v]), t: (key) => key, console: { error() {} },
      sendAgentCommand: async (_sid, cmd) => {
        if (cmd.type === "get_state") return { model: selected, thinkingLevel: "off" };
        if (fails) throw new Error("lost response");
        return selected;
      },
    };
    await compile(scope)("faux", "new");
    assert.equal(calls.some(([type]) => type === "reload"), busy === "idle");
    if (busy !== "idle") {
      assert.deepEqual(calls.filter(([type]) => type === "model").at(-1)[1], { provider: "faux", modelId: "new" });
      assert.ok(calls.some(([type, value]) => type === "level" && value === "off"));
    }
    assert.equal(scope.modelSwitchPendingRef.current, false);
  });
}

function historyRace() {
  const older = { role: "user", content: "older", timestamp: 1 };
  const previous = { role: "user", content: "previous", timestamp: 2 };
  const recovered = { role: "user", content: "recovered on reconnect", timestamp: 3 };
  const history = Promise.withResolvers(), liveState = Promise.withResolvers(), command = Promise.withResolvers();
  const snapshot = { sessionId: "s", leafId: "3", context: {
    model: { provider: "faux", modelId: "old" }, thinkingLevel: "high",
    messages: [previous, recovered], entryIds: ["2", "3"], oldestEntryId: "2", hasMore: true,
  } };
  const ref = (current) => ({ current });
  const state = { override: null, thinkingLevel: "medium", messages: [older, previous], data: null, reads: [] };
  const scope = {
    isNew: false, currentModelOverride: null, sessionIdRef: ref("s"), sessionHookMountedRef: ref(true),
    endedSessionRef: ref(null), navigationPendingRef: ref(false), historyBranchRef: ref(0), promptRunIdRef: ref(1),
    contextUsageRequestIdRef: ref(0), localAppendSeqRef: ref(0), modelSwitchPendingRef: ref(false), modelSelectionVersionRef: ref(0), modelSelectionAppliedIdRef: ref(0),
    agentRunningRef: ref(true), bashRunningRef: ref(false), sessionToolsPinnedRef: ref(false),
    loadedHistoryRef: ref({ messages: [older, previous], entryIds: ["1", "2"], oldestEntryId: "1", hasMore: false }),
    mergeLoadedHistory, CONFIGURED_TOOL_PRESET: "configured", carryMessageKeys: () => new Map(),
    setCurrentModelOverride: (value) => { state.override = typeof value === "function" ? value(state.override) : value; },
    setThinkingLevel: (value) => { state.thinkingLevel = value; },
    setData: (value) => { state.data = typeof value === "function" ? value(state.data) : value; }, setMessages: (value) => { state.messages = typeof value === "function" ? value(state.messages) : value; },
    setEntryIds: (value) => { state.entryIds = value; }, setModelSwitching() {}, setLoading() {}, setError() {},
    setMessageKeyAliases() {}, setActiveLeafId() {}, setHistoryCursor() {}, setHasEarlierMessages() {}, setToolPresetState() {},
    deliveredUserRef: ref(null), setLiveUserEntryIds() {},
    applyContextUsage() {}, setSystemPrompt() {}, setQueuedMessages() {}, addNotice() {}, t: (key) => key,
    sendAgentCommand: async () => command.promise,
    fetch: async (url) => {
      state.reads.push(url);
      return url.endsWith("/state") ? liveState.promise : history.promise;
    },
  };
  scope.loadSession = callback("loadSession", scope);
  const switchModel = () => callback("handleModelChange", scope)("faux", "new");
  const finishSwitch = () => command.resolve({ provider: "faux", id: "new", thinkingLevel: "off" });
  const finishHistory = (response = { ok: true, json: async () => snapshot }) => history.resolve(response);
  return { scope, state, snapshot, recovered, switchModel, finishSwitch, finishHistory, liveState };
}

for (const order of ["read before switch", "read during switch", "response during switch"]) {
  test(`${order}: stale model/thinking cannot replace the selection, but history still merges`, async () => {
    const f = historyRace();
    const read = order === "read during switch" ? null : f.scope.loadSession("s");
    const switching = f.switchModel();
    const pendingRead = read ?? f.scope.loadSession("s");
    if (order === "response during switch") {
      f.finishHistory();
      await pendingRead;
      assert.deepEqual(f.state.override, { provider: "faux", modelId: "new" });
      assert.equal(f.state.thinkingLevel, "medium", "a pending switch also fences historical thinking");
    }
    f.finishSwitch();
    await switching;
    assert.equal(f.scope.modelSwitchPendingRef.current, false);
    f.finishHistory();
    await pendingRead;
    assert.deepEqual(f.state.override ?? f.state.data.context.model, { provider: "faux", modelId: "new" });
    assert.equal(f.state.thinkingLevel, "off");
    assert.deepEqual(f.state.entryIds, ["1", "2", "3"]);
    assert.equal(f.state.messages.at(-1), f.recovered);
    assert.equal(f.state.reads.length, 1, "switching mid-run must not reload history");
  });
}

test("a delayed includeState response cannot restore the pre-switch thinking level", async () => {
  const f = historyRace();
  const read = f.scope.loadSession("s", false, true);
  f.finishHistory();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.state.reads.length, 2, "the live-state read is now pending");
  const switching = f.switchModel();
  f.finishSwitch();
  await switching;
  f.liveState.resolve({ ok: true, json: async () => ({ running: true, state: { thinkingLevel: "high" } }) });
  await read;
  assert.deepEqual(f.state.override, { provider: "faux", modelId: "new" });
  assert.equal(f.state.thinkingLevel, "off");
});

test("history requested after a completed switch still aligns canonical model and thinking", async () => {
  const f = historyRace();
  const switching = f.switchModel();
  f.finishSwitch();
  await switching;
  f.snapshot.context.model = { provider: "faux", modelId: "new" };
  f.snapshot.context.thinkingLevel = "low";
  f.finishHistory();
  await f.scope.loadSession("s");
  assert.equal(f.state.override, null, "fresh history may clear the optimistic override");
  assert.deepEqual(f.state.data.context.model, { provider: "faux", modelId: "new" });
  assert.equal(f.state.thinkingLevel, "low");
});

for (const [busy, reader, missing = false] of [
  ["idle", "loadSession"], ["agent", "loadSession"], ["bash", "loadSession"],
  ["idle", "fetchContextPage"], ["idle", "loadSession", true],
]) {
  test(`${busy}/${reader}${missing ? "/404" : ""}: a fresh read clears the override before an older model snapshot returns`, async () => {
    const f = historyRace();
    f.scope.agentRunningRef.current = busy === "agent";
    f.scope.bashRunningRef.current = busy === "bash";
    const fresh = Promise.withResolvers();
    const originalFetch = f.scope.fetch;
    f.scope.fetch = (url) => {
      if (f.state.reads.length === 0) return originalFetch(url);
      f.state.reads.push(url);
      return fresh.promise;
    };
    const oldRead = callback(reader, f.scope)("s", missing ? true : undefined);
    const switching = f.switchModel();
    f.finishSwitch();
    const freshRead = busy === "idle" ? switching : switching.then(() => f.scope.loadSession("s"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.state.reads.length, 2, "idle switch reloads itself; running switch uses the later reconciliation read");
    const current = { ...f.snapshot, context: { ...f.snapshot.context, model: { provider: "faux", modelId: "new" }, thinkingLevel: "off" } };
    fresh.resolve({ ok: true, json: async () => current });
    await freshRead;
    assert.equal(f.state.override, null);
    assert.deepEqual(f.state.data.context.model, current.context.model);
    f.finishHistory(missing ? { status: 404, ok: false } : undefined);
    await oldRead;
    assert.equal(f.state.override, null);
    assert.deepEqual(f.state.override ?? f.state.data.context.model, current.context.model);
    assert.equal(f.state.data.context.thinkingLevel, "off");
    assert.equal(f.state.thinkingLevel, "off");
    assert.deepEqual(f.state.entryIds, reader === "fetchContextPage" ? ["2", "3"] : ["1", "2", "3"]);
    assert.equal(f.state.messages.at(-1), f.recovered);
  });
}

for (const pending of ["history", "live-state"]) test(`within one selection version, an older ${pending} response cannot overwrite a newer accepted model/thinking snapshot`, async () => {
  const f = historyRace();
  const originalFetch = f.scope.fetch;
  f.scope.fetch = (url) => url.endsWith("/state") ? f.liveState.promise
    : f.state.reads.length === 0 ? originalFetch(url) : Promise.resolve({
      ok: true, json: async () => ({ ...f.snapshot, context: { ...f.snapshot.context, model: { provider: "faux", modelId: "new" }, thinkingLevel: "off" } }),
    });
  const oldRead = f.scope.loadSession("s", false, true);
  if (pending === "live-state") {
    f.finishHistory();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.state.data.context.model.modelId, "old", "R1 history applied before its live-state read stalled");
  }
  await f.scope.loadSession("s");
  assert.equal(f.state.override, null);
  assert.equal(f.state.data.context.model.modelId, "new");
  f.finishHistory();
  f.liveState.resolve({ ok: true, json: async () => ({ running: true, state: { thinkingLevel: "high" } }) });
  await oldRead;
  assert.equal(f.state.data.context.model.modelId, "new");
  assert.equal(f.state.data.context.thinkingLevel, "off");
  assert.equal(f.state.thinkingLevel, "off");
});
}
