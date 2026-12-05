import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// === agent-event-stream.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { createAgentEventStream } = await jiti.import("./agent-event-stream.ts");
const decoder = new TextDecoder();

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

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
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Timed out reading SSE chunk")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function decodeData(chunk) {
  const text = decoder.decode(chunk.value);
  assert.match(text, /^data: /);
  return JSON.parse(text.slice("data: ".length));
}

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
  const startup = deferred();
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const reader = openStream(
    t,
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    startup.promise,
  );

  const transport = await readWithin(reader);
  assert.equal(decoder.decode(transport.value), ":\n\n");

  const snapshot = { role: "assistant", content: [{ type: "text", text: "Hello" }] };
  let listener;
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  startup.resolve({
    isStreaming: true,
    streamingMessage: snapshot,
    runningTools: [{ id: "call-1", name: "bash" }],
    onEvent(nextListener) {
      subscribeCount += 1;
      listener = nextListener;
      nextListener({
        type: "message_update",
        message: snapshot,
        assistantMessageEvent: { type: "text_delta", delta: "ignored" },
      });
      nextListener({ type: "agent_start" });
      return () => { unsubscribeCount += 1; };
    },
  });

  const connected = decodeData(await readWithin(reader));
  const messageStart = decodeData(await readWithin(reader));
  const replayedEvent = decodeData(await readWithin(reader));
  assert.equal(subscribeCount, 1);
  assert.deepEqual(connected, {
    type: "connected",
    sessionId: "session-id",
    isStreaming: true,
    pendingExtensionUiIds: [],
    runningTools: [{ id: "call-1", name: "bash" }],
  });
  assert.deepEqual(messageStart, { type: "agent_start" });
  assert.deepEqual(replayedEvent, { type: "message_start", message: snapshot });

  listener({
    type: "message_update",
    message: { ...snapshot },
    assistantMessageEvent: {
      type: "text_delta",
      delta: "!",
      partial: { ...snapshot },
    },
  });
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "!" },
  });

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
    Promise.resolve({
      isStreaming: false,
      streamingMessage: undefined,
      runningTools: [],
      onEvent() {
        return () => { eventUnsubscribed += 1; };
      },
      onClose(listener) {
        closeListener = listener;
        return () => { closeUnsubscribed += 1; };
      },
    }),
  );

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "connected",
    sessionId: "session-id",
    isStreaming: false,
    pendingExtensionUiIds: [],
    runningTools: [],
  });

  closeListener();
  assert.equal((await readWithin(reader)).done, true);
  assert.equal(eventUnsubscribed, 1);
  assert.equal(closeUnsubscribed, 1);
});

test("reports a startup failure in-band after opening the transport", async (t) => {
  const reader = openStream(
    t,
    new Request("http://localhost/events"),
    "session-id",
    Promise.reject(new Error("broken config")),
  );

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "startup_error",
    errorMessage: "Failed to start agent: broken config",
  });
  assert.equal((await readWithin(reader)).done, true);
});

test("does not subscribe when the client cancels during startup", async (t) => {
  const startup = deferred();
  let subscribeCount = 0;
  const reader = openStream(
    t,
    new Request("http://localhost/events"),
    "session-id",
    startup.promise,
  );

  await readWithin(reader);
  await reader.cancel();
  startup.resolve({
    isStreaming: false,
    streamingMessage: undefined,
    runningTools: [],
    onEvent() {
      subscribeCount += 1;
      return () => {};
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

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
  await new Promise((resolve) => setImmediate(resolve));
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
      isStreaming: false,
      streamingMessage: undefined,
      runningTools: [],
      onEvent(_listener, keepAlive) {
        receivedKeepAlive = keepAlive;
        return () => {};
      },
    }),
  );

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "connected",
    sessionId: "session-id",
    isStreaming: false,
    pendingExtensionUiIds: [],
    runningTools: [],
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
    onEvent(listener) {
      replay.forEach(listener);
      return () => {};
    },
  }));
  await readWithin(reader);
  const connected = decodeData(await readWithin(reader));
  assert.deepEqual(connected.pendingExtensionUiIds, ["dialog", "panel"]);
  for (const event of replay) assert.deepEqual(decodeData(await readWithin(reader)), event);
});
}

// === agent-event-stream-shutdown.test.mjs ===
{
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  createAgentEventStream,
  closeAllAgentEventStreams,
  getLiveAgentEventStreamCount,
  resetAgentEventStreamShutdownForTests,
} = await jiti.import("./agent-event-stream.ts");

function fakeSession() {
  const listeners = new Set();
  return {
    isStreaming: false,
    streamingMessage: undefined,
    runningTools: [],
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose() { return () => {}; },
  };
}

test("shutdown closes live streams so Next's drain can finish", async (t) => {
  t.after(resetAgentEventStreamShutdownForTests);
  const before = getLiveAgentEventStreamCount();
  const streams = [1, 2, 3].map((n) => createAgentEventStream(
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
  const stream = createAgentEventStream(
    { signal: new AbortController().signal },
    "solo",
    Promise.resolve(fakeSession()),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(getLiveAgentEventStreamCount(), before + 1);

  await stream.cancel();
  assert.equal(getLiveAgentEventStreamCount(), before, "a cancelled stream must unregister");
});

test("a stream that registers after the shutdown sweep closes instead of lingering", async (t) => {
  t.after(resetAgentEventStreamShutdownForTests);
  closeAllAgentEventStreams();
  const stream = createAgentEventStream(
    { signal: new AbortController().signal },
    "late",
    Promise.resolve(fakeSession()),
  );
  await new Promise((r) => setImmediate(r));
  // Next's drain would otherwise wait forever on a connection nobody closes.
  assert.equal(getLiveAgentEventStreamCount(), 0, "a late stream must not be registered");
  await stream.cancel().catch(() => {});
});
}
