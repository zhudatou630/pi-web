import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// agent-event-stream
const { createAgentEventStream, getLiveAgentEventStreamCount: streamBackpressureGetLiveAgentEventStreamCount } = await jiti.import("./agent-event-stream.ts");
const decoder = new TextDecoder();

const mkSession = (overrides = {}) => ({ leafId: null, isStreaming: false, streamingMessage: undefined, runningTools: [], ...overrides });

function openStream(t, req, sessionId, sessionPromise) {
  const stream = createAgentEventStream(req, sessionId, sessionPromise);
  const reader = stream.getReader();
  t.after(() => { void reader.cancel(); });
  return reader;
}

async function readWithin(reader, timeoutMs = 1_000) {
  let timeout;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Timed out reading SSE chunk")), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function decodeData(chunk) { const text = decoder.decode(chunk.value); assert.match(text, /^data: /); return JSON.parse(text.slice("data: ".length)); }

test("reconnect projects the snapshot only after identity-based replay deduplication", async (t) => {
  const snapshot = {
    role: "assistant",
    content: [
      { type: "text", text: "answer", textSignature: "provider-secret" },
      { type: "thinking", thinking: "", thinkingSignature: "provider-secret" },
      { type: "toolCall", id: "call", name: "test", thoughtSignature: "provider-secret", arguments: { textSignature: "keep" } },
    ],
  };
  const original = structuredClone(snapshot);
  const reader = openStream(t, new Request("http://localhost/events"), "session-id", Promise.resolve({
    isStreaming: true, streamingMessage: snapshot, runningTools: [],
    onEvent(listener) {
      listener({ type: "message_start", message: snapshot });
      listener({ type: "message_update", message: snapshot, assistantMessageEvent: { type: "text_delta", delta: "duplicate" } });
      listener({ type: "agent_start" });
      return () => {};
    },
  }));
  await readWithin(reader); // transport
  assert.equal(decodeData(await readWithin(reader)).type, "connected");
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "agent_start" });
  const projected = decodeData(await readWithin(reader));
  assert.equal(projected.type, "message_start");
  assert.equal(JSON.stringify(projected).includes("provider-secret"), false);
  assert.equal(projected.message.content[2].arguments.textSignature, "keep");
  assert.deepEqual(snapshot, original);
});

test("opens the transport before a slow session is ready and snapshots after subscribing", async (t) => {
  const startup = Promise.withResolvers();
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const reader = openStream(t, new Request("http://localhost/events", { signal: abortController.signal }), "session-id", startup.promise);

  const transport = await readWithin(reader);
  assert.equal(decoder.decode(transport.value), ":\n\n");

  const snapshot = { role: "assistant", content: [{ type: "text", text: "Hello" }] };
  let listener;
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  startup.resolve(mkSession({
    isStreaming: true, streamingMessage: snapshot, runningTools: [{ id: "call-1", name: "bash" }],
    onEvent(nextListener) {
      subscribeCount += 1;
      listener = nextListener;
      nextListener({ type: "message_update", message: snapshot, assistantMessageEvent: { type: "text_delta", delta: "ignored" }, });
      nextListener({ type: "agent_start" });
      return () => { unsubscribeCount += 1; };
    },
  }));

  const connected = decodeData(await readWithin(reader));
  const messageStart = decodeData(await readWithin(reader));
  const replayedEvent = decodeData(await readWithin(reader));
  assert.equal(subscribeCount, 1);
  assert.deepEqual(connected, {
    type: "connected", sessionId: "session-id", leafId: null, isStreaming: true, pendingExtensionUiIds: [], runningTools: [{ id: "call-1", name: "bash" }],
  });
  assert.deepEqual(messageStart, { type: "agent_start" });
  assert.deepEqual(replayedEvent, { type: "message_start", message: snapshot });

  listener({ type: "message_update", message: { ...snapshot }, assistantMessageEvent: { type: "text_delta", delta: "!", partial: { ...snapshot } }, });
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "!" }, });

  abortController.abort();
  assert.equal(unsubscribeCount, 1);
  assert.equal((await readWithin(reader)).done, true);
});

test("closes an established stream when its session is destroyed", async (t) => {
  let closeListener;
  let eventUnsubscribed = 0;
  let closeUnsubscribed = 0;
  const reader = openStream(
    t,
    new Request("http://localhost/events"),
    "session-id",
    Promise.resolve(mkSession({
      onEvent() { return () => { eventUnsubscribed += 1; }; },
      onClose(listener) { closeListener = listener; return () => { closeUnsubscribed += 1; }; },
    })),
  );

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "connected", sessionId: "session-id", leafId: null, isStreaming: false, pendingExtensionUiIds: [], runningTools: [],
  });

  closeListener();
  assert.equal((await readWithin(reader)).done, true);
  assert.equal(eventUnsubscribed, 1);
  assert.equal(closeUnsubscribed, 1);
});

test("reports a startup failure in-band after opening the transport", async (t) => {
  const reader = openStream(t, new Request("http://localhost/events"), "session-id", Promise.reject(new Error("broken config")));

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "startup_error", errorMessage: "Failed to start agent: broken config", });
  assert.equal((await readWithin(reader)).done, true);
});

test("does not subscribe when the client cancels during startup", async (t) => {
  const startup = Promise.withResolvers();
  let subscribeCount = 0;
  const reader = openStream( t, new Request("http://localhost/events"), "session-id", startup.promise);

  await readWithin(reader);
  await reader.cancel();
  startup.resolve({ isStreaming: false, streamingMessage: undefined, runningTools: [], onEvent() { subscribeCount += 1; return () => {}; }, });
  await new Promise(setImmediate);

  assert.equal(subscribeCount, 0);
});

test("closes an already-aborted request and handles a later startup rejection", async (t) => {
  const abortController = new AbortController();
  abortController.abort();
  const reader = openStream(
    t,
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    Promise.reject(new Error("startup failed after disconnect")),
  );

  assert.equal((await readWithin(reader)).done, true);
  await new Promise(setImmediate);
});

test("SSE onEvent uses keepAlive true", async (t) => {
  let receivedKeepAlive;
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const reader = openStream(
    t,
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    Promise.resolve({
      leafId: "latest", isStreaming: false, streamingMessage: undefined, runningTools: [],
      onEvent(_listener, keepAlive) { receivedKeepAlive = keepAlive; return () => {}; },
    }),
  );

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "connected", sessionId: "session-id", leafId: "latest", isStreaming: false, pendingExtensionUiIds: [], runningTools: [],
  });
  assert.equal(receivedKeepAlive, true);
});

test("connected lists blocking requests replayed by the wrapper before replay delivery", async (t) => {
  const replay = [
    { type: "extension_ui_request", method: "input", id: "dialog" },
    { type: "extension_ui_request", method: "custom", id: "panel", lines: ["one"] },
    { type: "extension_ui_request", method: "notify", id: "notice", message: "startup" },
  ];
  const reader = openStream(t, new Request("http://localhost/events"), "session-id", Promise.resolve({
    isStreaming: false, runningTools: [],
    onEvent(listener) { replay.forEach(listener); return () => {}; },
  }));
  await readWithin(reader);
  const connected = decodeData(await readWithin(reader));
  assert.deepEqual(connected.pendingExtensionUiIds, ["dialog", "panel"]);
  for (const event of replay) assert.deepEqual(decodeData(await readWithin(reader)), event);
});

// agent-event-stream-shutdown
const uncachedJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  createAgentEventStream: streamShutdownCreateAgentEventStream, closeAllAgentEventStreams, getLiveAgentEventStreamCount,
  resetAgentEventStreamShutdownForTests,
} = await uncachedJiti.import("./agent-event-stream.ts");

function fakeSession() {
  const listeners = new Set();
  return mkSession({ onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); }, onClose() { return () => {}; }, });
}

test("shutdown closes live streams so Next's drain can finish", async (t) => {
  t.after(resetAgentEventStreamShutdownForTests);
  const before = getLiveAgentEventStreamCount();
  const streams = [1, 2, 3].map((n) => streamShutdownCreateAgentEventStream(
    { signal: new AbortController().signal },
    `s${n}`,
    Promise.resolve(fakeSession()),
  ));
  // ReadableStream constructors may defer start(); give them a turn.
  await new Promise((r) => setImmediate(r));

  assert.equal(getLiveAgentEventStreamCount() - before, 3, "every stream must register");

  const closed = closeAllAgentEventStreams();
  assert.ok(closed >= 3, "shutdown must close the live streams");
  assert.equal(getLiveAgentEventStreamCount(), 0, "the registry must be drained");

  // Cancelling an already-closed stream must stay a no-op, not throw.
  closeAllAgentEventStreams();
  await Promise.all(streams.map((s) => s.cancel().catch(() => {})));
});

test("a cancelled stream leaves the registry", async () => {
  // `closeAllAgentEventStreams` marks the process as shutting down for the rest of
  // its life (that is the point), so re-open it for this test.
  resetAgentEventStreamShutdownForTests();
  const before = getLiveAgentEventStreamCount();
  const stream = streamShutdownCreateAgentEventStream({ signal: new AbortController().signal }, "solo", Promise.resolve(fakeSession()));
  await new Promise((r) => setImmediate(r));
  assert.equal(getLiveAgentEventStreamCount(), before + 1);

  await stream.cancel();
  assert.equal(getLiveAgentEventStreamCount(), before, "a cancelled stream must unregister");
});

test("a stream that registers after the shutdown sweep closes instead of lingering", async (t) => {
  t.after(resetAgentEventStreamShutdownForTests);
  closeAllAgentEventStreams();
  const stream = streamShutdownCreateAgentEventStream({ signal: new AbortController().signal }, "late", Promise.resolve(fakeSession()));
  await new Promise((r) => setImmediate(r));
  // Next's drain would otherwise wait forever on a connection nobody closes.
  assert.equal(getLiveAgentEventStreamCount(), 0, "a late stream must not be registered");
  await stream.cancel().catch(() => {});
});

// agent-event-stream-backpressure
const nextTurn = () => new Promise(setImmediate);
const decode = (chunk) => JSON.parse(new TextDecoder().decode(chunk.value).slice(6));

function session() {
  let listener;
  let unsubscribed = 0;
  return {
    ...mkSession({ isStreaming: true }),
    onEvent(fn, keepAlive) { assert.equal(keepAlive, true); listener = fn; return () => { unsubscribed += 1; }; },
    emit: (event) => listener(event), get unsubscribed() { return unsubscribed; },
  };
}

function limit(t, value) {
  const previous = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(value);
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = previous;
  });
}

function delta(text, contentIndex = 0, type = "text_delta") {
  return { type: "message_update", assistantMessageEvent: { type, contentIndex, delta: text } };
}

async function deltaStream(t) {
  const current = session();
  const abort = new AbortController();
  t.after(() => abort.abort());
  let close;
  current.onClose = (fn) => { close = fn; return () => {}; };
  const reader = createAgentEventStream({ signal: abort.signal }, "deltas", Promise.resolve(current)).getReader();
  await reader.read(); // transport
  await reader.read(); // handshake
  return { reader, emit: current.emit, close, abort };
}

test("first delta goes immediately, then each busy 33 ms window sends one batch", { timeout: 1_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { reader, emit } = await deltaStream(t);
  emit(delta("a"));
  assert.deepEqual(decode(await reader.read()), delta("a"));
  emit(delta("b"));
  t.mock.timers.tick(32);
  emit(delta("c"));
  t.mock.timers.tick(1);
  assert.deepEqual(decode(await reader.read()), delta("bc"));
  emit(delta("d"));
  emit(delta("e"));
  t.mock.timers.tick(33);
  assert.deepEqual(decode(await reader.read()), delta("de"));
  t.mock.timers.tick(33);
  emit(delta("f"));
  assert.deepEqual(decode(await reader.read()), delta("f"));
});

test("a block change, tool update or end flushes pending deltas in order", async (t) => {
  const { reader, emit } = await deltaStream(t);
  const thought = (text) => delta(text, 1, "thinking_delta");
  const tools = [
    ...["{", '"k":1', "}"].map((text) => delta(text, 2, "toolcall_delta")),
    { type: "tool_execution_end", toolCallId: "tool" },
  ];
  const end = { type: "session_ended" };
  [delta("a"), delta("b"), delta("c", 1), delta("d", 1), thought("e"), thought("f"), thought("g"),
    ...tools, thought("h"), thought("i"), end].forEach(emit);
  for (const event of [delta("a"), delta("b"), delta("c", 1), delta("d", 1), thought("e"), thought("fg"),
    ...tools, thought("h"), thought("i"), end]) {
    assert.deepEqual(decodeData(await readWithin(reader)), event);
  }
  assert.equal((await readWithin(reader)).done, true);
});

test("a normal session close drains pending deltas", async (t) => {
  const { reader, emit, close } = await deltaStream(t);
  emit(delta("a"));
  emit(delta("b"));
  close();
  assert.deepEqual(decode(await reader.read()), delta("a"));
  assert.deepEqual(decode(await reader.read()), delta("b"));
  assert.equal((await reader.read()).done, true);
});

for (const reason of ["cancel", "abort", "backlog error"]) {
  test(`pending delta timer is cleared on ${reason}`, async (t) => {
    limit(t, 64 * 1024);
    t.mock.method(console, "warn", () => {});
    const { reader, emit, abort } = await deltaStream(t);
    const start = t.mock.method(globalThis, "setTimeout");
    const clear = t.mock.method(globalThis, "clearTimeout");
    emit(delta("a"));
    emit(delta("pending"));
    assert.deepEqual(decode(await reader.read()), delta("a"));
    const timer = start.mock.calls[0].result;
    if (reason === "backlog error") {
      emit({ type: "message_end", message: { role: "user", content: "x".repeat(70_000) } });
      await assert.rejects(reader.read(), /client backlog exceeded/);
    } else {
      if (reason === "cancel") await reader.cancel();
      else abort.abort();
      assert.equal((await reader.read()).done, true);
    }
    assert.ok(clear.mock.calls.some((call) => call.arguments[0] === timer));
  });
}

test("slow SSE client drops only reparable deltas, retaining block starts and authoritative ends", async (t) => {
  limit(t, 2 * 1024 * 1024);
  const current = session();
  const stream = createAgentEventStream(new Request("http://localhost/events"), "slow", Promise.resolve(current));
  const reader = stream.getReader();
  t.after(() => reader.cancel());
  await reader.read(); // transport
  await reader.read(); // handshake
  current.emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  for (let i = 0; i < 100; i += 1) {
    current.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(100_000), contentIndex: 0 } });
    current.emit({ type: "tool_execution_update", partialResult: { content: [{ type: "text", text: "x".repeat(100_000) }] } });
    current.emit({ type: "bash_output", id: "run", output: "x".repeat(16 * 1024) });
  }
  current.emit({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "authoritative", contentIndex: 0 } });
  current.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "authoritative" }] } });
  current.emit({ type: "prompt_done" });
  const events = [];
  while (events.at(-1)?.type !== "prompt_done") events.push(decode(await reader.read()));
  assert.ok(events.length < 15);
  assert.equal(events[0].assistantMessageEvent.type, "text_start");
  assert.equal(events.at(-3).assistantMessageEvent.type, "text_end");
  assert.equal(events.at(-3).assistantMessageEvent.content, "authoritative");
  assert.equal(events.at(-2).type, "message_end");
});

test("unrecoverable backlog is counted in UTF-8 bytes, error-closed, and resnapshotted on reconnect", async (t) => {
  limit(t, 64 * 1024);
  t.mock.method(console, "warn", () => {});
  const before = streamBackpressureGetLiveAgentEventStreamCount();
  const current = session();
  const stream = createAgentEventStream(new Request("http://localhost/events"), "slow", Promise.resolve(current));
  const reader = stream.getReader();
  // Error instead of close must discard even chunks queued before the overflow.
  const closed = assert.rejects(reader.closed, /client backlog exceeded/);
  await nextTurn();
  // A non-assistant message_start crosses as its role only, so fill with message_end.
  current.emit({ type: "message_end", message: { role: "user", content: "x".repeat(40_000) } });
  current.emit({ type: "message_end", message: { role: "user", content: "界".repeat(12_000) } });
  await closed;
  await assert.rejects(reader.read(), /client backlog exceeded/);
  assert.equal(current.unsubscribed, 1);
  assert.equal(streamBackpressureGetLiveAgentEventStreamCount(), before);

  current.streamingMessage = { role: "assistant", content: [{ type: "text", text: "recovered" }] };
  const retry = createAgentEventStream(new Request("http://localhost/events"), "slow", Promise.resolve(current)).getReader();
  t.after(() => retry.cancel());
  await retry.read();
  assert.equal(decode(await retry.read()).type, "connected");
  assert.deepEqual(decode(await retry.read()), { type: "message_start", message: current.streamingMessage });
});
