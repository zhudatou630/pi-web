import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const sharedJiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const uncachedJiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentCommandError, isPromptRejectedError, sendAgentCommand } = await uncachedJiti.import("./agent-client.ts");
const { AgentEventConnection } = await sharedJiti.import("./agent-event-connection.ts");
const {
  isEventIncludedInSnapshot,
  StreamingToolInput,
  toClientAgentEvent,
} = await sharedJiti.import("./agent-event-wire.ts");
const { createAgentEventStream } = await sharedJiti.import("./agent-event-stream.ts");
const { GET } = await sharedJiti.import("../app/api/terminal/[id]/events/route.ts");
const { FileWatchEventSource } = await sharedJiti.import("./file-watch-client.ts");

// === agent-client.test.mjs ===
{

test("agent command HTTP rejections are distinguishable from transport failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => new Response(
    JSON.stringify({
      error: "Authentication failed",
      code: "prompt_rejected",
      accepted: false,
    }),
    { status: 500, headers: { "Content-Type": "application/json" } },
  );

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error instanceof AgentCommandError, true);
      assert.equal(error.status, 500);
      assert.equal(error.message, "Authentication failed");
      assert.equal(error.code, "prompt_rejected");
      assert.equal(error.accepted, false);
      assert.equal(isPromptRejectedError(error), true);
      return true;
    },
  );

  const transportError = new TypeError("connection reset");
  globalThis.fetch = async () => {
    throw transportError;
  };

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error, transportError);
      assert.equal(error instanceof AgentCommandError, false);
      assert.equal(isPromptRejectedError(error), false);
      return true;
    },
  );
});

test("agent errors preserve missing-cwd fields across the HTTP boundary", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({ error: "Gone", reason: "cwd-missing", cwd: "/removed", code: "prompt_rejected", accepted: false }, { status: 400 });
  await assert.rejects(sendAgentCommand("session", { type: "prompt" }), (error) => {
    assert.equal(error.reason, "cwd-missing");
    assert.equal(error.cwd, "/removed");
    assert.equal(isPromptRejectedError(error), true);
    return true;
  });
});

test("only an explicit negative prompt acknowledgement is definitive", () => {
  assert.equal(
    isPromptRejectedError(new AgentCommandError("proxy failure", 502)),
    false,
  );
  assert.equal(
    isPromptRejectedError(new AgentCommandError("generic API failure", 500, "internal_error", false)),
    false,
  );
});
}

// === agent-event-connection.test.mjs ===
{

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

class FakeEventSource {
  readyState = CONNECTING;
  onmessage = null;
  onerror = null;
  closeCount = 0;

  open() { this.readyState = OPEN; }
  message(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
  error() {
    this.readyState = CLOSED;
    this.onerror?.(new Event("error"));
  }
  close() {
    this.readyState = CLOSED;
    this.closeCount += 1;
  }
}

function createHarness({ readinessTimeoutMs = 100, reconnectDelayMs = 5, staleAfterMs = 75_000 } = {}) {
  const sources = [];
  const events = [];
  const unexpectedErrors = [];
  let activeSession = "session-a";
  let demand = false;
  const connection = new AgentEventConnection({
    createSource(sessionId) {
      const source = new FakeEventSource();
      source.sessionId = sessionId;
      sources.push(source);
      return source;
    },
    onEvent(event) { events.push(event); },
    shouldMaintain: (sessionId) => demand && sessionId === activeSession,
    readinessTimeoutMs,
    reconnectDelayMs,
    staleAfterMs,
    onUnexpectedError(error) { unexpectedErrors.push(error); },
  });
  return {
    connection,
    sources,
    events,
    unexpectedErrors,
    setActiveSession(sessionId) { activeSession = sessionId; },
    setDemand(value) { demand = value; },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("explicit exit stops retries only for this connection instance, not a reopened view", async () => {
  const f = createHarness(); f.setDemand(true);
  const ready = f.connection.ensureConnected("session-a");
  f.sources[0].open(); f.sources[0].message({ type: "connected" }); await ready;
  f.sources[0].message({ type: "session_ended", sessionId: "session-a" });
  f.sources[0].error(); f.connection.maintain("session-a");
  await assert.rejects(f.connection.reconnect("session-a"), { status: "closed" });
  await wait(15); assert.equal(f.sources.length, 1);
  assert.deepEqual(f.events.map((event) => event.type), ["connected", "session_ended"]);
  const reopened = createHarness();
  const next = reopened.connection.ensureConnected("session-a");
  reopened.sources[0].open(); reopened.sources[0].message({ type: "connected" }); await next;
  reopened.connection.close();
});

test("shares one source and waits past the former transport deadline", async () => {
  const { connection, sources, events } = createHarness();
  const first = connection.ensureConnected("session-a");
  const second = connection.ensureConnected("session-a");

  assert.equal(sources.length, 1);
  sources[0].open();
  await wait(20);
  sources[0].message({ type: "connected" });
  await Promise.all([first, second]);

  sources[0].message({ type: "agent_start" });
  assert.deepEqual(events.map((event) => event.type), ["connected", "agent_start"]);
});

test("times out all waiters and closes the stalled source", async () => {
  const { connection, sources } = createHarness({ readinessTimeoutMs: 10 });
  const first = connection.ensureConnected("session-a");
  const second = connection.ensureConnected("session-a");

  await assert.rejects(first, (error) => error.status === "ready_timeout");
  await assert.rejects(second, (error) => error.status === "ready_timeout");
  assert.equal(sources[0].closeCount, 1);
});

test("manual close rejects waiters and isolates late events", async () => {
  const { connection, sources, events } = createHarness();
  const abandoned = connection.ensureConnected("session-a");
  const oldSource = sources[0];
  connection.close();
  await assert.rejects(abandoned, (error) => error.status === "closed");

  const replacement = connection.ensureConnected("session-a");
  oldSource.open();
  oldSource.message({ type: "connected" });
  await nextTurn();
  assert.deepEqual(events, []);

  sources[1].open();
  sources[1].message({ type: "connected" });
  await replacement;
});

test("surfaces startup errors without retrying or dispatching them", async () => {
  const { connection, sources, events } = createHarness();
  const ready = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "startup_error", errorMessage: "broken config" });

  await assert.rejects(ready, (error) => (
    error.status === "startup_error" && error.message === "broken config"
  ));
  await wait(10);
  assert.equal(sources.length, 1);
  assert.deepEqual(events, []);
});

test("replaces a previously connected CONNECTING source only once", async () => {
  const { connection, sources } = createHarness();
  const initial = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await initial;

  sources[0].readyState = CONNECTING;
  const first = connection.ensureConnected("session-a");
  const second = connection.ensureConnected("session-a");
  await nextTurn();
  assert.equal(sources.length, 2);

  sources[1].open();
  sources[1].message({ type: "connected" });
  await Promise.all([first, second]);
});

test("passive maintenance retries a transient failure once", async () => {
  const { connection, sources, setDemand } = createHarness();
  setDemand(true);
  connection.maintain("session-a");
  sources[0].error();
  await wait(10);
  assert.equal(sources.length, 2);

  sources[1].open();
  sources[1].message({ type: "connected" });
  await wait(10);
  assert.equal(sources.length, 2);
});

test("an explicit startup error cancels a pending passive retry", async () => {
  const { connection, sources, setDemand } = createHarness();
  setDemand(true);
  connection.maintain("session-a");
  sources[0].error();

  const explicit = connection.ensureConnected("session-a");
  sources[1].open();
  sources[1].message({ type: "startup_error", errorMessage: "terminal" });
  await assert.rejects(explicit, (error) => error.status === "startup_error");
  await wait(10);
  assert.equal(sources.length, 2);
});

test("dropped demand, session switches, and close cannot revive an old retry", async () => {
  const first = createHarness();
  first.setDemand(true);
  first.connection.maintain("session-a");
  first.sources[0].error();
  first.setDemand(false);
  await wait(10);
  assert.equal(first.sources.length, 1);

  const second = createHarness();
  second.setDemand(true);
  second.connection.maintain("session-a");
  second.sources[0].error();
  second.setActiveSession("session-b");
  const ready = second.connection.ensureConnected("session-b");
  second.sources[1].open();
  second.sources[1].message({ type: "connected" });
  await ready;
  await wait(10);
  assert.equal(second.sources.length, 2);

  const closed = createHarness();
  closed.setDemand(true);
  closed.connection.maintain("session-a");
  closed.sources[0].error();
  closed.connection.close();
  await wait(10);
  assert.equal(closed.sources.length, 1);
});

test("forced reconnect replaces the source and isolates late events", async () => {
  const { connection, sources, events } = createHarness();
  const first = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await first;

  const replaced = connection.reconnect("session-a");
  assert.equal(sources.length, 2);
  assert.equal(sources[0].closeCount, 1);

  sources[0].message({ type: "notify", message: "old" });
  sources[1].open();
  sources[1].message({ type: "connected" });
  sources[1].message({ type: "notify", message: "new" });
  await replaced;

  assert.deepEqual(events.map((event) => event.type), ["connected", "connected", "notify"]);
  assert.equal(events.at(-1).message, "new");
});

test("manual close does not let a waiter follow a later connection", async () => {
  const { connection, sources } = createHarness();
  const abandoned = connection.ensureConnected("session-a");
  connection.close();
  const replacement = connection.ensureConnected("session-a");
  sources[1].open();
  sources[1].message({ type: "connected" });
  await assert.rejects(abandoned, (error) => error.status === "closed");
  await replacement;
});

test("same-session reconnect lets an in-flight waiter follow the new source", async () => {
  const { connection, sources } = createHarness();
  const first = connection.ensureConnected("session-a");
  sources[0].open();

  const replaced = connection.reconnect("session-a");
  assert.equal(sources.length, 2);
  sources[1].open();
  sources[1].message({ type: "connected" });
  await Promise.all([first, replaced]);
  assert.equal(sources[0].closeCount, 1);
});

test("same-session reconnect does not hide a startup error without a replacement", async () => {
  const { connection, sources } = createHarness();
  const first = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "startup_error", errorMessage: "broken config" });
  await assert.rejects(first, (error) => (
    error.status === "startup_error" && error.message === "broken config"
  ));
});
}

// === agent-event-wire.test.mjs ===
{

test("tool elapsed replay and measured end duration survive wire projection", () => {
  for (const event of [
    { type: "tool_execution_start", toolCallId: "a", toolName: "bash", elapsedMs: 37400 },
    { type: "tool_execution_end", toolCallId: "a", toolName: "bash", durationMs: 4200, isError: false },
  ]) assert.deepEqual(toClientAgentEvent(event), event);
});

function assistantMessage(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: 1,
  };
}

test("bash wire sends replaceable snapshots, never SDK per-chunk deltas", () => {
  assert.equal(toClientAgentEvent({ type: "bash_execution_update", delta: "large chunk" }), null);
  const event = { type: "bash_output", id: "run", command: "pwd", startedAt: 1, excludeFromContext: false, output: "tail" };
  assert.deepEqual(toClientAgentEvent(event), event);
});

test("wire projection removes signatures from assistant starts, ends and update payloads", () => {
  const toolCall = {
    type: "toolCall", id: "call", name: "test", thoughtSignature: "provider-secret",
    arguments: { thoughtSignature: "user argument" },
  };
  const message = assistantMessage("answer");
  message.content[0].textSignature = "provider-secret";
  message.content.push({ type: "thinking", thinking: "", thinkingSignature: "provider-secret" }, toolCall);
  const original = structuredClone(message);
  for (const type of ["message_start", "message_end"]) {
    const projected = toClientAgentEvent({ type, message });
    assert.equal(JSON.stringify(projected).includes("provider-secret"), false);
    assert.equal(projected.message.content[2].arguments.thoughtSignature, "user argument");
  }
  for (const update of [
    { type: "toolcall_end", contentIndex: 2, toolCall, partial: message },
    { type: "toolcall_end", contentIndex: 2, toolCall },
    { type: "done", reason: "stop", message },
    { type: "error", reason: "error", error: message },
    { type: "thinking_start", contentIndex: 1, partial: message },
  ]) {
    const event = { type: "message_update", message, assistantMessageEvent: update };
    const before = structuredClone(event);
    const projected = toClientAgentEvent(event);
    assert.equal(JSON.stringify(projected).includes("provider-secret"), false);
    assert.deepEqual(event, before);
  }
  assert.deepEqual(message, original);
});

test("projects message_update onto Pi 0.84's JSON/RPC delta shape", () => {
  const partial = assistantMessage("Hello");
  const projected = toClientAgentEvent({
    type: "message_update",
    message: partial,
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: "o",
      partial,
    },
  });

  assert.deepEqual(projected, {
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: "o",
    },
  });
  assert.equal(Object.hasOwn(projected, "message"), false);
  assert.equal(Object.hasOwn(projected.assistantMessageEvent, "partial"), false);
});

test("keeps tool identity on toolcall_start without sending the cumulative partial", () => {
  const partial = {
    ...assistantMessage(""),
    content: [{
      type: "toolCall",
      id: "call-write-1",
      name: "write",
      arguments: {},
      partialJson: "",
    }],
  };
  const projected = toClientAgentEvent({
    type: "message_update",
    message: partial,
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      partial,
    },
  });

  assert.deepEqual(projected, {
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      id: "call-write-1",
      toolName: "write",
    },
  });
  assert.equal(Object.hasOwn(projected, "message"), false);
  assert.equal(Object.hasOwn(projected.assistantMessageEvent, "partial"), false);
});

test("refreshes late tool identity on toolcall_delta", () => {
  const partial = {
    ...assistantMessage(""),
    content: [{
      type: "toolCall",
      id: "call-late-1",
      name: "write",
      arguments: { path: "/tmp/file" },
      partialJson: '{"path":"/tmp/file"',
    }],
  };
  const projected = toClientAgentEvent({
    type: "message_update",
    message: partial,
    assistantMessageEvent: {
      type: "toolcall_delta",
      contentIndex: 0,
      delta: '"/tmp/file"',
      partial,
    },
  });

  assert.deepEqual(projected, {
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_delta",
      contentIndex: 0,
      delta: '"/tmp/file"',
      id: "call-late-1",
      toolName: "write",
    },
  });
});

test("does not whitelist assistant delta event types", () => {
  const projected = toClientAgentEvent({
    type: "message_update",
    message: assistantMessage("future"),
    assistantMessageEvent: {
      type: "future_delta",
      contentIndex: 3,
      value: "kept",
      partial: assistantMessage("future"),
    },
  });

  assert.deepEqual(projected, {
    type: "message_update",
    assistantMessageEvent: {
      type: "future_delta",
      contentIndex: 3,
      value: "kept",
    },
  });
});

test("rejects a malformed message_update without breaking the stream", () => {
  assert.equal(toClientAgentEvent({
    type: "message_update",
    assistantMessageEvent: null,
  }), null);
});

test("recognizes only the in-flight event already covered by a snapshot", () => {
  const snapshot = assistantMessage("Hello");
  assert.equal(isEventIncludedInSnapshot({
    type: "message_update",
    message: snapshot,
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "o" },
  }, snapshot), true);
  assert.equal(isEventIncludedInSnapshot({
    type: "message_update",
    message: { ...snapshot },
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "!" },
  }, snapshot), false);
  assert.equal(isEventIncludedInSnapshot({
    type: "message_end",
    message: snapshot,
  }, snapshot), false);
});

test("keeps the existing event omissions and slim agent_end", () => {
  assert.equal(toClientAgentEvent({ type: "turn_start" }), null);
  assert.equal(toClientAgentEvent({ type: "turn_end" }), null);
  assert.deepEqual(
    toClientAgentEvent({ type: "agent_end", messages: [assistantMessage("done")] }),
    { type: "agent_end" },
  );

  const messageStart = { type: "message_start", message: assistantMessage("") };
  assert.strictEqual(toClientAgentEvent(messageStart), messageStart);
});

test("forwards tool execution progress without repeating tool arguments", () => {
  const partialResult = {
    content: [{ type: "text", text: "Running phase 2" }],
    details: { phase: 2 },
  };

  assert.deepEqual(toClientAgentEvent({
    type: "tool_execution_update",
    toolCallId: "call-workflow-1",
    toolName: "workflow",
    args: { large: "repeated input" },
    partialResult,
  }), {
    type: "tool_execution_update",
    toolCallId: "call-workflow-1",
    toolName: "workflow",
    partialResult,
  });
});

function projectedStreamBytes(totalLength) {
  const chunkSize = 64;
  let text = "";
  let bytes = 0;

  for (let offset = 0; offset < totalLength; offset += chunkSize) {
    const delta = "x".repeat(Math.min(chunkSize, totalLength - offset));
    text += delta;
    const partial = assistantMessage(text);
    const projected = toClientAgentEvent({
      type: "message_update",
      message: partial,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta,
        partial,
      },
    });

    assert.equal(Object.hasOwn(projected, "message"), false);
    assert.equal(Object.hasOwn(projected.assistantMessageEvent, "partial"), false);
    bytes += Buffer.byteLength(JSON.stringify(projected));
  }

  return bytes;
}

test("serialized streaming traffic grows linearly with response length", () => {
  const twoKiB = projectedStreamBytes(2 * 1024);
  const fourKiB = projectedStreamBytes(4 * 1024);
  assert.ok(fourKiB / twoKiB < 2.2, `expected near-linear growth, got ${fourKiB / twoKiB}`);
});

function projectedToolStreamBytes(totalLength) {
  const chunkSize = 64;
  let rawInput = "";
  let bytes = 0;

  for (let offset = 0; offset < totalLength; offset += chunkSize) {
    const delta = "x".repeat(Math.min(chunkSize, totalLength - offset));
    rawInput += delta;
    const partial = {
      ...assistantMessage(""),
      content: [{
        type: "toolCall",
        id: "call-write-1",
        name: "write",
        arguments: { content: rawInput },
        partialJson: rawInput,
      }],
    };
    const projected = toClientAgentEvent({
      type: "message_update",
      message: partial,
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 0,
        delta,
        partial,
      },
    });

    assert.equal(Object.hasOwn(projected, "message"), false);
    assert.equal(Object.hasOwn(projected.assistantMessageEvent, "partial"), false);
    bytes += Buffer.byteLength(JSON.stringify(projected));
  }

  return bytes;
}

test("serialized tool-input traffic grows linearly with write content", () => {
  const twoKiB = projectedToolStreamBytes(2 * 1024);
  const fourKiB = projectedToolStreamBytes(4 * 1024);
  assert.ok(fourKiB / twoKiB < 2.2, `expected near-linear growth, got ${fourKiB / twoKiB}`);
});

test("sends only the role of a non-assistant message_start; message_end keeps the body", () => {
  const toolResult = { role: "toolResult", toolCallId: "t1", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] };
  assert.deepEqual(toClientAgentEvent({ type: "message_start", message: toolResult }), { type: "message_start", message: { role: "toolResult" } });
  assert.equal(toClientAgentEvent({ type: "message_end", message: toolResult }).message, toolResult);
  const assistant = assistantMessage("hi");
  assert.equal(toClientAgentEvent({ type: "message_start", message: assistant }).message, assistant);
});

test("StreamingToolInput gives the snapshot of the last seen update its raw tool input", () => {
  const tracker = new StreamingToolInput();
  const block = { type: "toolCall", id: "call-1", name: "write", arguments: { path: "/tmp/f" } };
  const update = (type, extra = {}) => {
    const message = { ...assistantMessage(""), content: [{ type: "text", text: "x" }, block] };
    tracker.observe({ type: "message_update", message, assistantMessageEvent: { type, contentIndex: 1, ...extra } });
    return message;
  };
  tracker.observe({ type: "message_start", message: assistantMessage("") });
  update("toolcall_start");
  update("toolcall_delta", { delta: '{"path":' });
  const last = update("toolcall_delta", { delta: '"/tmp/f","content":"hel' });

  const projected = tracker.project(last);
  assert.equal(projected.content[1].rawInput, '{"path":"/tmp/f","content":"hel');
  assert.strictEqual(projected.content[0], last.content[0]);
  assert.equal(Object.hasOwn(block, "rawInput"), false, "the SDK's block is not mutated");
  // pi sets its state before listeners run: a newer snapshot than the last seen update gets no raw text.
  const newer = { ...last };
  assert.strictEqual(tracker.project(newer), newer);

  const ended = update("toolcall_end");
  assert.strictEqual(tracker.project(ended), ended);
  tracker.observe({ type: "message_end", message: ended });
  assert.equal(tracker.project(undefined), undefined);
});
}

// === sse-heartbeat.test.mjs ===
{
const text = async (reader) => new TextDecoder().decode((await reader.read()).value);

test("agent heartbeat is data and abort closes the stream", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const abort = new AbortController();
  const reader = createAgentEventStream(new Request("http://localhost/events", { signal: abort.signal }), "agent", Promise.resolve({
    isStreaming: false, streamingMessage: null, runningTools: [], onEvent: () => () => {},
  })).getReader();
  await text(reader); // Flush comment, not the readiness handshake.
  assert.match(await text(reader), /"type":"connected"/);
  t.mock.timers.tick(30_000);
  assert.equal(await text(reader), 'data: {"type":"heartbeat"}\n\n');
  abort.abort();
  assert.equal((await reader.read()).done, true);
});

test("terminal heartbeat is data and abort releases its listener", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const old = globalThis.__piWebTerminals;
  const record = { listeners: new Set(), offset: 0, backlog: "", exited: false, cleanupTimer: null };
  globalThis.__piWebTerminals = new Map([["terminal", record]]);
  t.after(() => { clearTimeout(record.cleanupTimer); globalThis.__piWebTerminals = old; });
  const abort = new AbortController();
  const response = await GET(new Request("http://localhost/events", { signal: abort.signal }), { params: Promise.resolve({ id: "terminal" }) });
  const reader = response.body.getReader();
  await text(reader); // Flush comment.
  assert.match(await text(reader), /"type":"output"/);
  t.mock.timers.tick(30_000);
  assert.equal(await text(reader), 'event: heartbeat\ndata: {}\n\n');
  assert.equal(record.listeners.size, 1);
  abort.abort();
  assert.equal(record.listeners.size, 0);
  assert.equal((await reader.read()).done, true);
});
}

// === sse-watchdog.test.mjs ===
{

test("75s of silence replaces a ready agent stream through its normal handshake", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sources = [], events = [];
  const connection = new AgentEventConnection({
    createSource() {
      const source = { readyState: 1, close() { this.readyState = 2; }, onmessage: null, onerror: null };
      sources.push(source);
      return source;
    },
    onEvent: (event) => events.push(event.type),
    shouldMaintain: () => true,
    readinessTimeoutMs: 10_000,
    reconnectDelayMs: 1_000,
  });
  const data = (event) => sources.at(-1).onmessage({ data: JSON.stringify(event) });
  const ready = connection.ensureConnected("test");
  data({ type: "connected" });
  await ready;
  t.mock.timers.tick(30_000);
  data({ type: "heartbeat" });
  assert.deepEqual(events, ["connected"], "heartbeat does not reach state/rendering");
  t.mock.timers.tick(74_999);
  assert.equal(sources[0].readyState, 1);
  t.mock.timers.tick(1);
  assert.equal(sources[0].readyState, 2);
  t.mock.timers.tick(1_000);
  assert.equal(sources.length, 2);
  data({ type: "connected" });
  await Promise.resolve();
  assert.deepEqual(events, ["connected", "connected"], "existing reconcile receives the new handshake");
  connection.close();
  t.mock.timers.tick(100_000);
  assert.equal(sources.length, 2, "close cancels the watchdog");
});

test("file watches forward data, ignore heartbeat, replace silent sources and stop on close", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sources = [];
  const original = globalThis.EventSource;
  t.after(() => { if (original) globalThis.EventSource = original; else delete globalThis.EventSource; });
  globalThis.EventSource = class extends EventTarget {
    closed = false;
    constructor() { super(); sources.push(this); }
    close() { this.closed = true; }
  };
  const watch = new FileWatchEventSource("/watch");
  const events = [];
  for (const name of ["connected", "change", "heartbeat", "error"]) watch.addEventListener(name, () => events.push(name));
  sources[0].dispatchEvent(new MessageEvent("connected", { data: "{}" }));
  t.mock.timers.tick(30_000);
  sources[0].dispatchEvent(new MessageEvent("heartbeat", { data: "{}" }));
  t.mock.timers.tick(74_999);
  assert.equal(sources.length, 1);
  t.mock.timers.tick(1);
  assert.equal(sources.length, 2);
  assert.equal(sources[0].closed, true);
  sources[1].dispatchEvent(new MessageEvent("change", { data: "{}" }));
  assert.deepEqual(events, ["connected", "error", "change"]);
  watch.close();
  t.mock.timers.tick(100_000);
  assert.equal(sources.length, 2);
});
}
