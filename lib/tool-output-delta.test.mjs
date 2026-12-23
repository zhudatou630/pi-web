import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { toolOutputDelta, ToolOutputDecoder, ToolOutputEncoder } = await jiti.import("./tool-output-delta.ts");
const { createAgentEventStream } = await jiti.import("./agent-event-stream.ts");
const { AgentEventConnection, buildAgentEventSourceUrl } = await jiti.import("./agent-event-connection.ts");

const update = (text, id = "call-1", details = undefined) => ({
  type: "tool_execution_update", toolCallId: id, toolName: "bash", partialResult: { content: [{ type: "text", text }], details },
});
const apply = (previous, delta) => previous.slice(delta.start, delta.end) + delta.append;
const wireCopy = (value) => JSON.parse(JSON.stringify(value));
const lines = (from, to) => Array.from({ length: to - from }, (_, i) => `line ${from + i}: compiled module ${(from + i) * 7919}\n`).join("");

test("growing output is its new end, and a window that moved also drops its start", () => {
  assert.deepEqual(toolOutputDelta(lines(0, 100), lines(0, 103)), { start: 0, end: lines(0, 100).length, append: lines(100, 103) });
  assert.deepEqual(toolOutputDelta(lines(0, 1000), lines(20, 1003)), { start: lines(0, 20).length, end: lines(0, 1000).length, append: lines(1000, 1003) });
  const before = `${lines(0, 100)}progress 10%`;
  const after = `${lines(0, 100)}progress 20%`;
  assert.equal(apply(before, toolOutputDelta(before, after)), after);
});

test("output with little in common goes whole; repetitive output stays exact and quick", () => {
  assert.equal(toolOutputDelta(lines(0, 100), lines(500, 600)), null);
  assert.equal(toolOutputDelta("", "first"), null);
  assert.equal(toolOutputDelta("something", ""), null);
  const started = performance.now();
  for (const [previous, next] of [
    ["a".repeat(50_000), `${"a".repeat(49_000)}b`],
    [".\n".repeat(25_000), `${".\n".repeat(24_990)}done\n`],
    ["ab".repeat(25_000), "ba".repeat(25_000)],
  ]) {
    const delta = toolOutputDelta(previous, next);
    if (delta) assert.equal(apply(previous, delta), next);
  }
  assert.ok(performance.now() - started < 1_000);
});

test("the page rebuilds every update through drops, ends, half emoji and other content", () => {
  let seed = 5;
  const next = (count) => (seed = (seed * 48271) % 2147483647) % count;
  const pieces = ["compiled ok\n", "\u{1F600}", "warning: 中文\n", "\r 50%", "x".repeat(300), "\n"];
  const server = new ToolOutputEncoder();
  const page = new ToolOutputDecoder();
  const outputs = { a: "", b: "" };
  let deltas = 0;
  for (let round = 0; round < 3_000; round += 1) {
    const id = next(3) ? "a" : "b";
    if (next(200) === 0) {
      const end = next(2) ? { type: "tool_execution_end", toolCallId: id } : { type: "agent_end" };
      server.note(end);
      assert.deepEqual(page.decode(end), end);
      outputs[id] = "";
      continue;
    }
    for (let count = next(6); count >= 0; count -= 1) outputs[id] += pieces[next(pieces.length)];
    outputs[id] = outputs[id].slice(-3_000);
    const sent = next(50)
      ? update(outputs[id], id, { round })
      : { ...update("", id), partialResult: { content: [{ type: "image", data: "AA==", mimeType: "image/png" }] } };
    const wire = server.encode(sent);
    if (!next(5)) continue; // dropped by backpressure: never noted
    server.note(sent);
    if (wire.outputDelta) deltas += 1;
    assert.deepEqual(page.decode(wireCopy(wire)), wireCopy(sent));
  }
  assert.ok(deltas > 1_000, `${deltas} deltas`);
  assert.equal(new ToolOutputDecoder().decode({ ...update(""), outputDelta: { start: 0, end: 1, append: "x" } }), null);
});

/** A real stream read into the page's connection. */
async function relay(t, options) {
  let emit;
  const reader = createAgentEventStream(new Request("http://localhost/events"), "s", Promise.resolve({
    isStreaming: true, streamingMessage: undefined, runningTools: [],
    onEvent(listener) { emit = listener; return () => {}; },
  }), options).getReader();
  t.after(() => reader.cancel());
  const source = { readyState: 1, onmessage: null, onerror: null, close() {} };
  const received = [];
  const connection = new AgentEventConnection({
    createSource: () => source, onEvent: (event) => received.push(event), shouldMaintain: () => true,
    readinessTimeoutMs: 1_000, reconnectDelayMs: 1_000,
  });
  const connected = connection.ensureConnected("s");
  t.after(() => connection.close());
  const wire = [];
  const pump = async () => {
    const data = new TextDecoder().decode((await reader.read()).value).slice(6);
    wire.push(JSON.parse(data));
    source.onmessage({ data });
    return wire.at(-1);
  };
  await reader.read(); // transport
  await pump(); // connected
  await connected;
  wire.length = received.length = 0;
  return { emit: (event) => emit(event), pump, wire, received };
}

test("a stream sends changes only to a page that asks, which sees whole updates either way", async (t) => {
  assert.equal(buildAgentEventSourceUrl("a/b"), "/api/agent/a%2Fb/events?outputDeltas=1");
  const updates = [0, 1, 2].map((step) => update(lines(step * 5, 1_000 + step * 5)));
  const end = { type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", isError: false };
  const events = [...updates, end, updates[2]];
  for (const outputDeltas of [undefined, true]) {
    const stream = await relay(t, outputDeltas && { outputDeltas });
    for (const event of events) {
      stream.emit(event);
      await stream.pump();
    }
    assert.deepEqual(stream.received, wireCopy(events));
    // The call's end forgets its output, so the last update is whole again.
    assert.deepEqual(stream.wire.map((event) => event.outputDelta?.append),
      outputDeltas ? [undefined, lines(1_000, 1_005), lines(1_005, 1_010), undefined, undefined] : events.map(() => undefined));
  }
});

test("updates dropped by backpressure do not make the page's output drift", async (t) => {
  const stream = await relay(t, { outputDeltas: true });
  const first = update(lines(0, 1_000));
  stream.emit(first);
  await stream.pump();
  // Fill the queue past its high-water mark: the next updates are dropped.
  stream.emit({ type: "message_end", message: { role: "user", content: "x".repeat(600 * 1024) } });
  for (let step = 1; step <= 5; step += 1) stream.emit(update(lines(step * 5, 1_000 + step * 5)));
  await stream.pump();
  const last = update(lines(30, 1_030));
  stream.emit(last);
  const wire = await stream.pump();
  assert.equal(wire.outputDelta.append, lines(1_000, 1_030), "told against the last update the page got");
  assert.deepEqual(stream.received.at(-1), wireCopy(last));
  assert.equal(stream.received.length, 3);
});
