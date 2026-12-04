import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, getAwaitingInputRpcSessionIds } = await jiti.import("./rpc-manager.ts");
const { NO_TERMINAL_HANDOVER } = await jiti.import("./custom-ui-terminal.ts");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("awaiting-input listing tolerates pre-HMR wrappers and keeps current waiting ids", () => {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([
    ["legacy", { sessionId: "legacy", isRunning: () => true }],
    ["waiting-key", { sessionId: "waiting", isAwaitingInput() { return this.sessionId === "waiting"; } }],
    ["idle", { sessionId: "idle", isAwaitingInput: () => false }],
    ["fallback", { isAwaitingInput: () => true }],
    ["duplicate", { sessionId: "waiting", isAwaitingInput: () => true }],
  ]);
  try {
    assert.deepEqual(getAwaitingInputRpcSessionIds(), ["waiting", "fallback"]);
  } finally {
    globalThis.__piSessions = previous;
  }
});

function setup(t, handler = async () => {}) {
  let ui;
  const errors = [];
  const inner = {
    sessionId: "extension-ui-test",
    isStreaming: false, isCompacting: false, isBashRunning: false, isIdle: true,
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {}, abort() {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
    clearQueue: () => ({ steering: [], followUp: [] }),
    abortRetry() {}, abortCompaction() {}, abortBranchSummary() {}, dispose() {},
    // Use the SDK's actual command dispatch and idle-agent abort paths.
    prompt: AgentSession.prototype.prompt,
    _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
    abort: AgentSession.prototype.abort,
    waitForIdle: AgentSession.prototype.waitForIdle,
    _extensionRunner: {
      getCommand: () => ({ handler: () => handler(ui) }),
      createCommandContext: () => ({}),
      emitError: (error) => errors.push(error),
    },
    extensionRunner: {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  ui = wrapper.createExtensionUiContext();
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  return { wrapper, ui, events, errors };
}

test("startup TUI notifications replay with stable IDs after ordinary notices expire", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { wrapper, ui, events } = setup(t);
  wrapper.inner.bindExtensions = async ({ mode, uiContext }) => {
    assert.equal(mode, "tui");
    uiContext.notify("\x1b[31mReady\x1b[0m", "info");
    uiContext.notify("Ready", "info");
  };
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  ui.notify("Ordinary notice", "info");
  const live = events.filter((event) => event.method === "notify");
  assert.deepEqual(live.map((event) => event.message), ["Ready", "Ordinary notice"]);

  t.mock.timers.tick(2 * 60_000 + 1);
  const replay = [];
  wrapper.onEvent((event) => replay.push(event))();
  assert.deepEqual(replay, [live[0]]);
});

test("over-cap startup notifications still deliver live and do not consume diagnostic slots", async (t) => {
  const { wrapper, events } = setup(t);
  t.mock.method(console, "warn", () => {});
  wrapper.inner.bindExtensions = async ({ uiContext }) => {
    for (let i = 1; i <= 12; i += 1) uiContext.notify(`Startup note ${i}`, "info");
    wrapper.reportExtensionIssue({ type: "error", message: "Real startup diagnostic" });
  };
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  const liveMessages = events.filter((event) => event.method === "notify").map((event) => event.message);
  assert.equal(liveMessages.length, 13, "all 12 startup notices plus the diagnostic reached live listeners");
  assert.ok(liveMessages.includes("Startup note 12"));
  assert.ok(liveMessages.includes("Real startup diagnostic"));

  const replay = [];
  wrapper.onEvent((event) => replay.push(event))();
  const replayed = replay.filter((event) => event.method === "notify").map((event) => event.message);
  assert.equal(replayed.filter((m) => m.startsWith("Startup note")).length, 10, "replay retention is bounded to 10 startup notices");
  assert.ok(replayed.includes("Real startup diagnostic"), "diagnostic replay slot is preserved");
});

test("custom UI terminal handover reports an error and resolves without mounting", async (t) => {
  const { ui, events, wrapper } = setup(t);
  t.mock.method(console, "warn", () => {});
  assert.equal(await ui.custom((tui) => tui.stop()), undefined);
  assert.deepEqual(events.map(({ type, event, error }) => ({ type, event, error })), [
    { type: "extension_error", event: "custom_ui", error: NO_TERMINAL_HANDOVER },
  ]);
  assert.equal(wrapper.activeCustomUis.size, 0);
});

test("web extension colors remain palette ANSI while custom dialogs retain their plain theme", async (t) => {
  const { ui, wrapper, events } = setup(t);
  assert.equal(ui.theme.fg("accent", "link"), "\x1b[34mlink\x1b[39m");
  assert.equal(ui.theme.fg("error", "fail"), "\x1b[31mfail\x1b[39m");
  const pending = ui.custom((_tui, theme, _keys, done) => {
    assert.equal(theme.fg("accent", "plain"), "plain");
    done("ok");
    return { render: () => [] };
  });
  assert.equal(await pending, "ok");
  ui.setWidget("ignored", () => { throw new Error("widget factory must stay unused"); });
  assert.equal(events.some((event) => event.method === "setWidget"), false);
  wrapper.destroy();
});

for (const method of ["select", "confirm", "input", "editor", "custom"]) {
  test(`Stop unwinds a command waiting on ${method} and closes its UI`, async (t) => {
    let continued = false;
    let disposed = 0;
    const { wrapper, events, errors } = setup(t, async (ui) => {
      if (method === "custom") {
        await ui.custom(() => ({ render: () => ["Choose"], dispose: () => { disposed += 1; } }));
      } else {
        await ui[method]("Choose", method === "select" ? ["A", "B"] : "Details");
      }
      continued = true;
    });
    const sending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const request = events.find((event) => event.method === method);
    assert.ok(request);
    assert.equal(wrapper.isRunning(), true);

    await wrapper.send({ type: "abort" });
    await sending;
    await nextTurn();
    assert.equal(continued, false);
    assert.equal(wrapper.isRunning(), false);
    assert.equal(wrapper.pendingUiRequests.size, 0);
    assert.equal(wrapper.pendingUiResponses.size, 0);
    assert.equal(wrapper.activeCustomUis.size, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /cancelled by Stop/);
    assert.ok(events.some((event) => event.id === request.id && (event.type === "extension_ui_closed" || event.closed)));
    assert.ok(events.some((event) => event.type === "prompt_done"));
    assert.equal(disposed, method === "custom" ? 1 : 0);
    const replay = [];
    wrapper.onEvent((event) => replay.push(event))();
    assert.equal(replay.some((event) => event.id === request.id), false);

    const nextSending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const nextRequest = events.findLast((event) => event.method === method && !event.closed);
    assert.notEqual(nextRequest.id, request.id);
    if (method === "custom") wrapper.closeCustomUi(nextRequest.id, "A");
    else await wrapper.send({ type: "extension_ui_response", id: nextRequest.id, value: "A", confirmed: true });
    await nextSending;
    assert.equal(continued, true);
  });
}

test("normal cancel and caller abort keep UI defaults and notify all subscribers", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const pending = ui.select("Choose", ["A"]);
  const request = events.at(-1);
  await wrapper.send({ type: "extension_ui_response", id: request.id, cancelled: true });
  assert.equal(await pending, undefined);
  assert.deepEqual(events.at(-1), { type: "extension_ui_closed", id: request.id });

  const controller = new AbortController();
  const confirm = ui.confirm("Confirm", "Continue?", { signal: controller.signal });
  controller.abort();
  assert.equal(await confirm, false);
  assert.equal(wrapper.pendingUiRequests.size, 0);
});

test("a dialog's timeout counts only as a positive deadline setTimeout can hold, as in pi's TUI", async (t) => {
  const { wrapper, ui, events } = setup(t);
  for (const timeout of [-1, 0, Infinity, Number.MAX_SAFE_INTEGER, Number.NaN]) {
    const pending = ui.select("Choose", ["A"], { timeout });
    const request = events.at(-1);
    assert.equal("timeout" in request || "expiresAt" in request, false, String(timeout));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(wrapper.pendingUiRequests.has(request.id), true, `${timeout} waits for the person`);
    await wrapper.send({ type: "extension_ui_response", id: request.id, value: "A" });
    assert.equal(await pending, "A");
  }
  const pending = ui.confirm("Confirm", "Continue?", { timeout: 1 });
  const request = events.at(-1);
  assert.equal(request.timeout, 1);
  assert.equal(typeof request.expiresAt, "number");
  assert.equal(await pending, false);
});

test("awaiting input is a running run parked on a blocking dialog, never a notify or an idle session", async (t) => {
  let proceed;
  const { wrapper, events } = setup(t, async (ui) => {
    ui.notify("working");
    await new Promise((resolve) => { proceed = resolve; });
    await ui.confirm("\u001b[1mRun\u001b[0m the\n  migration?", "Details");
  });
  assert.equal(wrapper.isAwaitingInput(), false, "idle");
  assert.equal(wrapper.awaitingInputReason(), null);
  const sending = wrapper.send({ type: "prompt", message: "/choose" });
  await nextTurn();
  assert.equal(wrapper.isRunning(), true);
  assert.equal(wrapper.isAwaitingInput(), false, "a notify is not a dialog the run waits on");
  proceed();
  await nextTurn();
  const request = events.findLast((event) => event.method === "confirm");
  assert.equal(wrapper.isAwaitingInput(), true);
  // The sidebar's reason: the dialog title as one plain line.
  assert.equal(wrapper.awaitingInputReason(), "Run the migration?");
  await wrapper.send({ type: "extension_ui_response", id: request.id, confirmed: true });
  await sending;
  assert.equal(wrapper.isAwaitingInput(), false);
  assert.equal(wrapper.awaitingInputReason(), null);
});

test("status and array widgets follow the RPC fire-and-forget protocol", (t) => {
  const { ui, events } = setup(t);
  let factoryCalled = false;

  ui.setStatus("sync", "Ready");
  ui.setStatus("sync", undefined);
  ui.setWidget("summary", ["one", "two"], { placement: "belowEditor" });
  ui.setWidget("summary", undefined);
  ui.setWidget("factory", () => { factoryCalled = true; return {}; });

  const requests = events
    .filter((event) => event.method === "setStatus" || event.method === "setWidget")
    .map(({ id, ...event }) => {
      assert.equal(typeof id, "string");
      return event;
    });
  assert.deepEqual(requests, [
    { type: "extension_ui_request", method: "setStatus", statusKey: "sync", statusText: "Ready" },
    { type: "extension_ui_request", method: "setStatus", statusKey: "sync", statusText: undefined },
    { type: "extension_ui_request", method: "setWidget", widgetKey: "summary", widgetLines: ["one", "two"], widgetPlacement: "belowEditor" },
    { type: "extension_ui_request", method: "setWidget", widgetKey: "summary", widgetLines: undefined, widgetPlacement: undefined },
  ]);
  assert.equal(factoryCalled, false);
  assert.equal(events.some((event) => event.type === "extension_widgets"), false);
});

test("keepAlive subscribers keep idle runtime from disposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inner = {
    sessionId: "session-1",
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    extensionRunner: {},
    agent: { state: {} },
    subscribe: () => () => {},
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();
  const unsub = wrapper.onEvent(() => {}, true);
  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), true);
  unsub();
  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), false);
});

test("Stop cancels a custom UI factory that has not mounted yet", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let finishFactory;
  let disposed = false;
  const pending = ui.custom(() => new Promise((resolve) => { finishFactory = resolve; }));
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await nextTurn();
  await wrapper.send({ type: "abort" });
  await rejected;
  finishFactory({ render: () => ["Late panel"], dispose: () => { disposed = true; } });
  await nextTurn();
  assert.equal(disposed, true);
  assert.equal(events.some((event) => event.method === "custom"), false);
  assert.equal(wrapper.activeCustomUis.size, 0);
  await assert.rejects(ui.select("Reopen after Stop", ["A"]), { name: "AbortError" });
});

test("Stop before custom UI initialization does not invoke the factory", async (t) => {
  const { wrapper, ui } = setup(t);
  let invoked = false;
  const pending = ui.custom(() => { invoked = true; return { render: () => [] }; });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await wrapper.send({ type: "abort" });
  await rejected;
  assert.equal(invoked, false);
});
