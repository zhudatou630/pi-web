import assert from "node:assert/strict";
import test from "node:test";
import { createCustomUiInputQueue } from "./custom-ui-input.ts";

const key = (id, data) => ({ type: "extension_ui_input", id, data });

test("panels drain independently and batch discrete keys in order", async () => {
  const queue = createCustomUiInputQueue(), calls = [], held = Promise.withResolvers();
  const send = async (command) => {
    calls.push(command);
    if (command.data === "first") await held.promise;
  };
  const done = queue.enqueue(key("a", "first"), send);
  void queue.enqueue(key("a", "\x1b[A"), send);
  void queue.enqueue(key("a", "\x1b[B"), send);
  await queue.enqueue(key("b", "other"), send);
  assert.deepEqual(calls, [key("a", "first"), key("b", "other")]);
  held.resolve(); await done;
  assert.deepEqual(calls.slice(2), [key("a", ["\x1b[A", "\x1b[B"])]);
});

for (const end of ["close", "failure"]) test(`panel ${end} drops only its own pending keys`, async (t) => {
  t.mock.method(console, "error", () => {});
  const queue = createCustomUiInputQueue(), calls = [], held = Promise.withResolvers();
  const send = async (command) => {
    calls.push(command);
    await held.promise;
    if (command.id === "a" && end === "failure") throw new Error("offline");
  };
  const done = ["a", "b"].map((id) => {
    void queue.enqueue(key(id, "first"), send);
    return queue.enqueue(key(id, "next"), send);
  });
  if (end === "close") queue.close("a");
  held.resolve(); await Promise.all(done);
  assert.deepEqual(calls, [key("a", "first"), key("b", "first"), key("b", ["next"])]);
});

test("a 15 s timeout drops queued keys without retrying or blocking fresh input", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "error", () => {});
  const queue = createCustomUiInputQueue(), calls = [];
  let stalled;
  const send = async (command, signal) => {
    calls.push(command);
    if (stalled) return;
    stalled = signal;
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const done = queue.enqueue(key("a", "first"), send);
  void queue.enqueue(key("a", "second"), send);
  t.mock.timers.tick(14_999);
  assert.equal(stalled.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(stalled.aborted, true);
  await done;
  await queue.enqueue(key("a", "fresh"), send);
  assert.deepEqual(calls, [key("a", "first"), key("a", "fresh")]);
});
