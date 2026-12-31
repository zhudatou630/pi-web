import assert from "node:assert/strict";
import test from "node:test";
import { closeAllSseStreams, createSseStream, resetSseStreamShutdownForTests } from "./sse.ts";

test("shutdown closes live SSE streams across module copies and blocks late starts", async (t) => {
  t.after(resetSseStreamShutdownForTests);
  const route = await import("./sse.ts?route");
  const request = new Request("http://localhost/");
  let cleanups = 0;
  const start = ({ signal, close }) => {
    signal.addEventListener("abort", () => { cleanups++; close(); });
  };
  const streams = [createSseStream(request, start), route.createSseStream(request, start)];
  assert.equal(closeAllSseStreams(), 2);
  assert.equal(cleanups, 2);
  for (const stream of streams) assert.equal((await stream.getReader().read()).done, true);

  const lateStart = t.mock.fn();
  const late = route.createSseStream(request, lateStart);
  assert.equal(lateStart.mock.callCount(), 0);
  assert.equal((await late.getReader().read()).done, true);
  assert.equal(closeAllSseStreams(), 0);
  assert.equal(cleanups, 2);
});

test("SSE close, cancel, request abort and start errors unregister and abort the writer", async (t) => {
  t.after(resetSseStreamShutdownForTests);
  const controller = new AbortController();
  const request = new Request("http://localhost/", { signal: controller.signal });
  const writers = [];
  const open = (start) => createSseStream(request, (writer) => {
    writers.push(writer);
    return start?.(writer);
  });
  const closed = open(({ close }) => close());
  assert.equal((await closed.getReader().read()).done, true);
  await open().cancel();
  const failed = open(() => { throw new Error("start failed"); });
  await assert.rejects(failed.getReader().read(), /start failed/);
  const onDisconnect = async ({ signal, send, close }) => {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    send({ type: "cancelled" });
    close();
  };
  const disconnected = open(onDisconnect);
  controller.abort();
  for (const stream of [disconnected, open(onDisconnect)]) {
    assert.equal(await new Response(stream).text(), 'data: {"type":"cancelled"}\n\n');
  }
  for (const writer of writers) {
    assert.equal(writer.isClosed(), true);
    assert.equal(writer.signal.aborted, true);
  }
  assert.equal(closeAllSseStreams(), 0);
});
