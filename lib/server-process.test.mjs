import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { exitWithLauncher, LAUNCHER_IPC_ENV } from "./server-process.ts";

function mockProcess(env, ipc = {}) {
  const calls = [];
  const proc = Object.assign(new EventEmitter(), {
    env, pid: 123,
    kill: (...args) => calls.push(["kill", ...args]),
    exit: (code) => calls.push(["exit", code]),
  }, ipc);
  return { proc, calls };
}

test("consumes the marker and shuts down once on disconnect, with a timed fallback", async () => {
  const { proc, calls } = mockProcess({ [LAUNCHER_IPC_ENV]: "1" }, { send() {}, connected: true });
  exitWithLauncher(proc, 10, "linux");
  exitWithLauncher(proc, 10, "linux");
  assert.deepEqual(proc.env, {});
  assert.equal(proc.listenerCount("disconnect"), 1);
  assert.deepEqual(calls, []);
  proc.emit("disconnect");
  proc.emit("disconnect");
  assert.deepEqual(calls, [["kill", 123, "SIGTERM"]]);
  await delay(20);
  assert.deepEqual(calls, [["kill", 123, "SIGTERM"], ["exit", 143]]);
});

test("on win32, emits SIGTERM in-process so JS cleanup handlers run instead of hard-killing", async () => {
  const { proc, calls } = mockProcess({ [LAUNCHER_IPC_ENV]: "1" }, { send() {}, connected: true });
  const handled = [];
  proc.once("SIGTERM", (sig) => handled.push(sig));
  exitWithLauncher(proc, 10, "win32");
  proc.emit("disconnect");
  assert.deepEqual(handled, ["SIGTERM"]);
  assert.deepEqual(calls, []);
  await delay(20);
  assert.deepEqual(calls, [["exit", 143]]);
});

test("starts shutdown immediately if IPC has already disconnected", async () => {
  const { proc, calls } = mockProcess({ [LAUNCHER_IPC_ENV]: "1" }, { send() {}, connected: false });
  exitWithLauncher(proc, 10, "linux");
  assert.equal(proc.listenerCount("disconnect"), 0);
  assert.deepEqual(calls, [["kill", 123, "SIGTERM"]]);
  await delay(20);
  assert.deepEqual(calls, [["kill", 123, "SIGTERM"], ["exit", 143]]);
});

test("does not hook IPC without the marker or signal a process without actual IPC", () => {
  for (const [marker, ipc, expected] of [
    [undefined, { send() {}, connected: true }, {}],
    ["0", { send() {}, connected: true }, { [LAUNCHER_IPC_ENV]: "0" }],
    ["1", { connected: true }, {}],
  ]) {
    const { proc, calls } = mockProcess(marker === undefined ? {} : { [LAUNCHER_IPC_ENV]: marker }, ipc);
    exitWithLauncher(proc);
    assert.deepEqual(proc.env, expected);
    assert.equal(proc.listenerCount("disconnect"), 0);
    assert.deepEqual(calls, []);
  }
});

const serverModule = JSON.stringify(new URL("./server-process.ts", import.meta.url).href);
const nodeArgs = ["--experimental-strip-types", "--input-type=module", "-e"];

for (const stuck of [false, true]) {
  test(`server ${stuck ? "uses the deadline if SIGTERM stalls" : "exits cleanly on SIGTERM"} after launcher SIGKILL`, {
    skip: process.platform === "win32" && "requires POSIX signal handling", timeout: 5_000,
  }, async (t) => {
    const serverSource = String.raw`
      import { writeSync } from "node:fs";
      import { exitWithLauncher, LAUNCHER_IPC_ENV } from ${serverModule};
      exitWithLauncher(process, 200);
      process.on("SIGTERM", () => {
        writeSync(1, "SIGTERM\n");
        if (!${stuck}) process.exit(0);
      });
      process.on("exit", (code) => writeSync(1, "exit " + code + "\n"));
      setTimeout(() => process.exit(99), 2_000);
      process.send({ markerPresent: LAUNCHER_IPC_ENV in process.env });
    `;
    const launcher = spawn(process.execPath, [...nodeArgs, `
      import { spawn } from "node:child_process";
      const server = spawn(process.execPath, ${JSON.stringify([...nodeArgs, serverSource])}, {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        env: { ...process.env, ${LAUNCHER_IPC_ENV}: "1" },
      });
      server.once("message", (msg) => process.send(msg));
    `], { stdio: ["ignore", "pipe", "inherit", "ipc"] });
    t.after(() => launcher.kill("SIGKILL"));
    let output = "";
    launcher.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
    // The server inherits this pipe, so close also waits for the orphan to exit.
    const [closed] = await Promise.all([
      once(launcher, "close", { signal: t.signal }),
      once(launcher, "message", { signal: t.signal }).then(([message]) => {
        assert.deepEqual(message, { markerPresent: false });
        assert.ok(launcher.kill("SIGKILL"));
      }),
    ]);
    assert.deepEqual(closed, [null, "SIGKILL"]);
    assert.equal(output, `SIGTERM\nexit ${stuck ? 143 : 0}\n`);
  });
}

test("closed server output never reaches the uncaughtException logger", { timeout: 5_000 }, async (t) => {
  const child = spawn(process.execPath, [...nodeArgs, `
    import { ignoreClosedOutput } from ${serverModule};
    ignoreClosedOutput();
    let uncaught = 0;
    process.on("uncaughtException", () => {
      if (++uncaught === 3) process.exit(1);
      process.stderr.write("reporting uncaught error");
    });
    process.once("message", () => {
      for (const stream of [process.stdout, process.stderr]) {
        stream.write("server log", (error) => process.send(error?.code ?? "no error"));
      }
      setImmediate(() => {
        process.exitCode = Number(uncaught !== 0);
        process.disconnect();
      });
    });
    process.send("ready");
  `], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  const errors = [];
  const [closed] = await Promise.all([
    once(child, "close", { signal: t.signal }),
    once(child, "message", { signal: t.signal }).then(([ready]) => {
      assert.equal(ready, "ready");
      child.stdout.destroy();
      child.stderr.destroy();
      child.on("message", (error) => errors.push(error));
      child.send("write");
    }),
  ]);
  assert.deepEqual(closed, [0, null]);
  assert.equal(errors.length, 2);
  for (const error of errors) assert.match(error, /^(EPIPE|EIO)$/);
});
