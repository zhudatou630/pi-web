import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { jiti, jsonReq, readJson } from "../../../../lib/__fixtures__/test-helpers.mjs";

const { POST, DELETE } = await jiti.import("@/app/api/terminal/[id]/route.ts");
const { createTerminal, killTerminal } = await jiti.import("@/lib/terminal-manager.ts");

function terminal(t) {
  const calls = [];
  let exit;
  const pty = {
    onData() {},
    onExit(fn) { exit = fn; },
    kill() {},
    write(data) {
      if (data === "fail") throw new Error("write EIO");
      calls.push(data);
    },
    resize(cols, rows) { calls.push([cols, rows]); },
  };
  const id = createTerminal(process.cwd(), 80, 24, undefined, { loadPty: () => ({ spawn: () => pty }) });
  t.after(() => killTerminal(id, true));
  const path = `/api/terminal/${id}`;
  const ctx = { params: Promise.resolve({ id }) };
  const post = (body) => POST(jsonReq(path, "POST", body), ctx);
  return {
    calls, post,
    input: (seq, data, writerId = "page") => post({ type: "input", writerId, seq, data }),
    close: () => DELETE(jsonReq(path, "DELETE"), ctx),
    exit: () => exit({ exitCode: 0 }),
  };
}

const statuses = async (...requests) => (await Promise.all(requests)).map((r) => r.status);

test("input and resize share an order; duplicates before and after delivery apply once", async (t) => {
  const { calls, post, input } = terminal(t);
  const third = input(3, "b");
  const duplicate = input(3, "b");
  const second = post({ type: "resize", writerId: "page", seq: 2, cols: 90, rows: 1 });
  await setImmediate();
  assert.deepEqual(calls, []);
  assert.deepEqual(await statuses(input(1, "a"), third, duplicate, second), [200, 200, 200, 200]);
  assert.equal((await input(1, "a")).status, 200);
  assert.deepEqual(calls, ["a", [90, 2], "b"]);
});

test("a gap blocks neither other writers nor legacy requests without sequencing fields", async (t) => {
  const { calls, post, input } = terminal(t);
  const held = input(2, "b");
  assert.deepEqual(await statuses(input(1, "other", "other"), post({ type: "input", data: "old" }),
    post({ type: "resize", cols: 80, rows: 24 })), [200, 200, 200]);
  assert.deepEqual(calls, ["other", "old", [80, 24]]);
  assert.deepEqual(await statuses(input(1, "a"), held), [200, 200]);
  assert.deepEqual(calls.slice(-2), ["a", "b"]);
});

test("each gap has 10 seconds; timeout refuses the whole suffix including late arrivals", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, input } = terminal(t);
  const second = input(2, "b");
  await setImmediate();
  t.mock.timers.tick(9999);
  const fourth = input(4, "d");
  const fifth = input(5, "e");
  assert.deepEqual(await statuses(input(1, "a"), second), [200, 200]);
  t.mock.timers.tick(9999);
  assert.equal(await Promise.race([fourth, setImmediate()]), undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(await statuses(fourth, fifth, input(3, "c"), input(6, "f")), [409, 409, 409, 409]);
  assert.equal((await input(1, "new", "reconnected")).status, 200);
  assert.deepEqual(calls, ["a", "b", "new"]);
});

for (const action of ["close", "exit"]) {
  test(`${action} releases waiting commands and returns 404 immediately even for a new writer`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const shell = terminal(t);
    const held = shell.input(2, "b");
    await setImmediate();
    await shell[action]();
    const replies = statuses(held, shell.input(3, "c"), shell.input(5, "d", "new"));
    assert.deepEqual(await Promise.race([replies, setImmediate()]), [404, 404, 404]);
    assert.deepEqual(shell.calls, []);
  });
}

test("a PTY failure reaches the failing request and duplicates, and stops its suffix", async (t) => {
  const { calls, input } = terminal(t);
  const failed = [input(2, "fail"), input(2, "fail")];
  const held = input(3, "unsafe");
  await setImmediate();
  assert.equal((await input(1, "a")).status, 200);
  for (const request of [...failed, input(1, "fail", "other")]) {
    assert.deepEqual(await readJson(await request), [500, { error: "write EIO" }]);
  }
  assert.deepEqual(await statuses(held, input(2, "retry")), [409, 409]);
  assert.deepEqual(calls, ["a"]);
});

test("both command types reject invalid or partial sequence metadata", async (t) => {
  const { post, calls } = terminal(t);
  for (const command of [{ type: "input", data: "a" }, { type: "resize", cols: 80, rows: 24 }]) {
    for (const fields of [{ seq: 1 }, { writerId: "page" }, ...[0, -1, 1.5, "1", 2 ** 53].map((seq) => ({ writerId: "page", seq })),
      ...[null, 1, "", "x".repeat(65), "bad id"].map((writerId) => ({ seq: 1, writerId }))]) {
      assert.equal((await post({ ...command, ...fields })).status, 400);
    }
  }
  assert.deepEqual(calls, []);
});
