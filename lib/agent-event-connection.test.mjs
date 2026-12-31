import assert from "node:assert/strict";
import test from "node:test";
import { jiti } from "./__fixtures__/test-helpers.mjs";

const { AgentEventConnection } = await jiti.import("@/lib/agent-event-connection.ts");

test("one retry notification per outage, including a fresh drop before agent readiness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const retries = [], sources = [];
  let opens = 0;
  const connection = new AgentEventConnection({
    createSource() {
      const source = { readyState: 0, close() { this.readyState = 2; } };
      sources.push(source);
      return source;
    },
    onEvent() {}, shouldMaintain: () => true, readinessTimeoutMs: 60_000, reconnectDelayMs: 1000,
    onRetrying: (sid) => retries.push(sid), onOpen: () => opens++,
  });
  connection.maintain("a");
  for (let i = 0; i < 4; i++) {
    sources.at(-1).onerror();
    await new Promise(setImmediate);
    t.mock.timers.tick(1000);
  }
  assert.equal(sources.length, 5);
  assert.deepEqual(retries, ["a"]);
  sources[0].onopen();
  assert.equal(opens, 0, "an abandoned attempt cannot clear the current notice");
  sources.at(-1).onopen();
  assert.equal(opens, 1);
  sources.at(-1).onerror();
  assert.deepEqual(retries, ["a", "a"]);
  connection.close();
  connection.maintain("b");
  sources.at(-1).onerror();
  assert.deepEqual(retries, ["a", "a", "b"]);
  connection.close();
  await new Promise(setImmediate);
  t.mock.timers.tick(5000);
  assert.equal(sources.length, 6);
});
