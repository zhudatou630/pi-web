import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import React from "react";
import ReactDOM from "react-dom";
import addonFit from "@xterm/addon-fit";
import xterm from "@xterm/xterm";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import ts from "typescript";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import { createTerminalWriter, terminalRequest } from "../lib/terminal-client.ts";

const source = ts.createSourceFile("TerminalPanel.tsx", readFileSync(new URL("./TerminalPanel.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const outputHelper = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "createTerminalOutput");
assert.ok(outputHelper);
const createTerminalOutput = new Script(ts.transpileModule(`(${outputHelper.getText(source)})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText).runInNewContext();

test("only replayed snapshots suppress query replies, without dropping queued typing", async (t) => {
  const query = "\x1b[c";
  const reply = "\x1b[?1;2c";
  const scenarios = [
    { name: "new shell", snapshot: { data: query, offset: 3, reset: true }, replies: [reply] },
    { name: "first reconnect before any output", earlier: { data: "", offset: 0, reset: true }, snapshot: { data: query, offset: 3, reset: false }, replies: [reply] },
    { name: "reconnect with a cursor (output never drawn here)", earlier: { data: "\x1b[6n", offset: 4 }, snapshot: { data: query, offset: 7, reset: false }, replies: ["\x1b[1;1R", reply] },
    { name: "reconnect past the kept history (output never drawn here)", earlier: { data: "\x1b[6n", offset: 4 }, snapshot: { data: query, offset: 300_000, reset: true }, replies: ["\x1b[1;1R", reply] },
    { name: "restored tab or explicit reconnect", attachToExistingShell: true, snapshot: { data: query, offset: 3, reset: true }, replies: [] },
  ];
  for (const { name, attachToExistingShell = false, earlier, snapshot, replies } of scenarios) {
    await t.test(name, async () => {
      const terminal = new xterm.Terminal();
      try {
        const output = createTerminalOutput(terminal, attachToExistingShell);
        const sent = [];
        terminal.onData((data) => { if (!output.isReplayReply(data)) sent.push(data); });
        const write = (event) => output.write({ type: "output", ...event });
        if (earlier) write(earlier);
        write(snapshot);
        terminal.input("typed");
        write({ data: "\x1b[>c", offset: snapshot.offset + 4 });
        await new Promise((resolve) => terminal.write("", resolve));
        assert.deepEqual(sent, ["typed", ...replies, "\x1b[>0;276;0c"]);
      } finally {
        terminal.dispose();
      }
    });
  }
});

test("typing while xterm parses a replay still reaches the shell", async () => {
  const terminal = new xterm.Terminal();
  try {
    const output = createTerminalOutput(terminal, true);
    const sent = [];
    terminal.onData((data) => { if (!output.isReplayReply(data)) sent.push(data); });
    terminal.input("a"); // user input makes xterm parse the next write synchronously
    output.write({ type: "output", data: "\x1b[c", offset: 3, reset: true });
    terminal.input("typed");
    await new Promise((resolve) => terminal.write("", resolve));
    assert.deepEqual(sent, ["a", "typed"]);
  } finally {
    terminal.dispose();
  }
});

test("terminal errors preserve server diagnostics and explain non-JSON responses", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const body of [null, "<html>Server error</html>", "null"]) {
    fetch.mock.mockImplementation(async () => new Response(body, { status: 500 }));
    await assert.rejects(terminalRequest("/api/terminal"), /HTTP 500.*pi-web server log/);
  }
  fetch.mock.mockImplementation(async () => Response.json({ error: "Native module missing; run npm rebuild node-pty" }, { status: 500 }));
  await assert.rejects(terminalRequest("/api/terminal"), /Native module missing; run npm rebuild node-pty/);
});

function heldRequests(t) {
  const sent = [];
  const replies = [];
  t.mock.method(globalThis, "fetch", (_url, { body, signal }) => {
    sent.push(JSON.parse(body));
    const reply = Promise.withResolvers();
    replies.push({ ...reply, signal });
    return reply.promise;
  });
  return {
    sent, replies,
    async answer(index) { replies[index].resolve(Response.json({})); await setImmediate(); },
  };
}

async function type(writer, text) {
  for (const key of text) {
    writer.write(key);
    await setImmediate();
  }
}

test("three requests can overlap; same-tick writes and queued typing batch around resize barriers", async (t) => {
  const { sent, answer, replies } = heldRequests(t);
  const writer = createTerminalWriter("id", assert.fail);
  writer.write("a");
  writer.write("b");
  writer.resize(1, 1);
  await type(writer, "cde");
  const { writerId } = sent[0];
  assert.match(writerId, /^[0-9a-f]{32}$/);
  assert.deepEqual(sent, [
    { type: "input", data: "ab", writerId, seq: 1 },
    { type: "resize", cols: 2, rows: 2, writerId, seq: 2 },
    { type: "input", data: "c", writerId, seq: 3 },
  ]);
  await answer(1);
  assert.deepEqual(sent[3], { type: "input", data: "de", writerId, seq: 4 });
  await Promise.all([writer.stop(), writer.stop()]);
  assert.ok(replies.every(({ signal }) => signal.aborted));
  const other = createTerminalWriter("id", assert.fail);
  await type(other, "x");
  assert.notEqual(sent[4].writerId, writerId);
  assert.equal(sent[4].seq, 1);
  other.stop();
});

test("with fewer connections free it sends fewer requests at once, and tries again after a minute", async (t) => {
  const { sent, answer } = heldRequests(t);
  let report;
  let watching = false;
  setGlobal(t, "PerformanceObserver", class {
    constructor(callback) { report = (entries) => callback({ getEntries: () => entries }); }
    observe() { watching = true; }
    disconnect() { watching = false; }
  });
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const request = (waited, fields = {}) => ({ name: "http://host/api/terminal/id", startTime: now, fetchStart: now, connectStart: now, connectEnd: now, requestStart: now + waited, ...fields });
  const writer = createTerminalWriter("id", assert.fail);
  let answers = 0;
  /** How many of five keys go out before the first answer. */
  const atOnce = async () => {
    const before = sent.length;
    await type(writer, "abcde");
    const count = sent.length - before;
    while (answers < sent.length) await answer(answers++);
    return count;
  };
  assert.equal(await atOnce(), 3);
  // A pause closes connections: the keys after it wait for new ones to open, which is no shortage.
  report([request(180), request(180), request(0), request(180), request(180, { connectEnd: now + 180 }), request(180)]);
  report([request(180, { name: "http://host/api/sessions" })]);
  assert.equal(await atOnce(), 3);
  report([request(1), request(180), request(180), request(180)]);
  assert.equal(await atOnce(), 2);
  now += 10;
  report([1, 2, 3].map(() => request(180, { startTime: now - 10 - 1 })));
  assert.equal(await atOnce(), 2, "requests sent before the change do not count");
  report([request(180), request(180), request(180)]);
  assert.equal(await atOnce(), 1);
  report([request(180), request(180), request(180)]);
  assert.equal(await atOnce(), 1);
  now += 60_001;
  assert.equal(await atOnce(), 3);
  assert.equal(watching, true);
  writer.stop();
  assert.equal(watching, false);
});

test("large Unicode pastes preserve characters while bounding input requests", async (t) => {
  const chunks = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    chunks.push(JSON.parse(options.body).data);
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  const text = "a".repeat(32767) + "\u{1f600}".repeat(40000);
  writer.write(text);
  await setImmediate();
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every((chunk) => chunk.length <= 32768 && chunk.isWellFormed()));
  writer.stop();
});

test("ambiguous failure stops all delivery, drops queued commands and never retries", async (t) => {
  const { sent, replies } = heldRequests(t);
  const errors = [];
  const writer = createTerminalWriter("id", (error) => errors.push(error.message));
  await type(writer, "abcd");
  writer.resize(80, 24);
  replies[0].reject(new TypeError("Failed to fetch"));
  replies[1].reject(new Error("later failure"));
  await setImmediate();
  assert.ok(replies[2].signal.aborted);
  await type(writer, "e");
  assert.deepEqual(errors, ["Failed to fetch"]);
  assert.deepEqual(sent.map((body) => body.data), ["a", "b", "c"]);
  writer.stop();
});

function setGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
}

// Run the panel effects with a real headless xterm, replacing only DOM and transport.
async function mountPanel(t, { restored = false, fetch = async () => Response.json({}) } = {}) {
  const { TerminalPanel } = await jitiJsx.import("@/components/TerminalPanel.tsx");
  for (const name of ["useState", "useRef", "useEffect", "useCallback"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  t.mock.method(React, "useSyncExternalStore", () => false);
  t.mock.method(ReactDOM, "createPortal", (children) => children);
  const host = Object.assign(new EventTarget(), { offsetWidth: 480, offsetHeight: 640 });
  const browser = Object.assign(new EventTarget(), { fine: true, matchMedia: () => ({ matches: browser.fine }) });
  let view;
  t.after(() => view?.unmount()); // Before restoring window and the other globals.
  setGlobal(t, "window", browser);
  setGlobal(t, "navigator", { onLine: true });
  setGlobal(t, "getComputedStyle", () => ({ getPropertyValue: () => "" }));
  setGlobal(t, "ResizeObserver", class { observe() {} disconnect() {} });
  const streams = [];
  setGlobal(t, "EventSource", class extends EventTarget {
    static CLOSED = 2;
    constructor() { super(); streams.push(this); }
    close() { this.readyState = 2; }
  });
  const open = t.mock.method(xterm.Terminal.prototype, "open", () => {});
  const focus = t.mock.method(xterm.Terminal.prototype, "focus", () => {});
  const fit = t.mock.method(addonFit.FitAddon.prototype, "fit", () => {});
  t.mock.method(globalThis, "fetch", fetch);
  const closed = t.mock.fn();
  const tab = { id: "id", cwd: "/repo", restored };
  const props = { tab, active: true, actionsSlot: {}, onClosed: closed, onCloseError: assert.fail };
  view = hooks.renderHook((props) => {
    const panel = TerminalPanel(props);
    const xterm = panel.props.children.find((child) => child?.props?.className === "terminal-xterm");
    xterm.props.children.props.ref.current = host;
    return panel;
  }, props);
  await setImmediate();
  return {
    host, browser, closed,
    get stream() { return streams.at(-1); },
    get terminal() { return open.mock.calls.at(-1).this; },
    focuses: () => focus.mock.callCount(),
    fits: () => fit.mock.callCount(),
    active: (active) => view.rerender({ ...props, active }),
    close: (closing) => view.rerender({ ...props, tab: { ...tab, closing } }),
    action(title) {
      view.flush();
      return view.result.props.children[0].props.children.find((item) => item?.props?.title === title)?.props;
    },
    reconnect() {
      this.stream.close();
      this.stream.onerror();
      this.action("terminal.reconnect").onClick();
      view.flush();
    },
  };
}

for (const restored of [true, false]) {
  test(`a ${restored ? "restored" : "new"} terminal focuses only on user actions, not SSE opens`, async (t) => {
    const panel = await mountPanel(t, { restored });
    const initial = restored ? 0 : 1;
    assert.equal(panel.focuses(), initial);
    const fits = panel.fits();
    panel.stream.onopen();
    assert.equal(panel.fits(), fits + 1);
    const first = panel.stream;
    first.onerror();
    panel.browser.dispatchEvent(new Event("online"));
    assert.notEqual(panel.stream, first);
    panel.stream.onopen();
    assert.equal(panel.focuses(), initial);
    panel.active(false);
    panel.stream.onopen(); // Closed desktop panel still has dimensions.
    assert.equal(panel.focuses(), initial);
    panel.active(true);
    assert.equal(panel.focuses(), initial + 1);
    panel.reconnect();
    assert.equal(panel.focuses(), initial + 2);
    await setImmediate();
    panel.stream.onopen();
    assert.equal(panel.focuses(), initial + 2);
  });
}

test("input failure keeps Reconnect available through SSE error and reopen", async (t) => {
  const panel = await mountPanel(t, { fetch: async (url) => {
    if (url.endsWith("/id")) throw new TypeError("Failed to fetch");
    return Response.json({});
  } });
  panel.stream.onopen();
  panel.terminal.input("x");
  await setImmediate();
  const check = () => {
    assert.ok(panel.action("terminal.error"));
    assert.equal(panel.action("terminal.reconnect")?.disabled, false);
  };
  check();
  panel.stream.onerror();
  check();
  panel.stream.onopen();
  check();
});

test("zero-size and coarse pointer panels do not autofocus on activation", async (t) => {
  const panel = await mountPanel(t, { restored: true });
  panel.active(false);
  panel.host.offsetWidth = 0;
  panel.active(true);
  panel.active(false);
  panel.host.offsetWidth = 480;
  panel.browser.fine = false;
  panel.active(true);
  assert.equal(panel.focuses(), 0);
});

test("closing during terminal creation waits for the start response before DELETE", async (t) => {
  const start = Promise.withResolvers();
  const methods = [];
  const panel = await mountPanel(t, { fetch: async (_url, { method }) => {
    methods.push(method);
    if (method === "POST") await start.promise;
    return Response.json({});
  } });
  panel.close("close");
  await setImmediate();
  assert.deepEqual(methods, ["POST"]);
  start.resolve();
  await setImmediate();
  assert.deepEqual(methods, ["POST", "DELETE"]);
  assert.equal(panel.closed.mock.callCount(), 1);
});

for (const closing of ["close", "restart"]) {
  test(`${closing} aborts stalled input and completes without waiting for fetch to settle`, async (t) => {
    const signals = [];
    const methods = [];
    const panel = await mountPanel(t, { fetch: async (url, { method, signal }) => {
      methods.push(method);
      if (url.endsWith("/id") && method === "POST") {
        signals.push(signal);
        return new Promise(() => {});
      }
      return Response.json({});
    } });
    panel.stream.onopen();
    await type({ write: (data) => panel.terminal.input(data) }, "abcd");
    assert.equal(signals.length, 3);
    panel.close(closing);
    await setImmediate();
    assert.ok(signals.every((signal) => signal.aborted));
    assert.deepEqual(methods, ["POST", "POST", "POST", "POST", "DELETE"]);
    assert.equal(panel.closed.mock.callCount(), 1);
  });
}

test("a hidden panel never resizes the PTY, and showing it syncs even an unchanged size", async (t) => {
  const { createTerminalSizeSync } = await jitiJsx.import("@/components/TerminalPanel.tsx");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let shown = false;
  const calls = [];
  const { sync } = createTerminalSizeSync(() => shown, () => calls.push("fit"), () => calls.push("send"));

  sync(); // connected while hidden
  t.mock.timers.tick(150);
  assert.deepEqual(calls, []);

  shown = true;
  sync(); // fit() changes nothing here, the size still goes out, once
  sync();
  t.mock.timers.tick(150);
  assert.deepEqual(calls, ["fit", "fit", "send"]);

  sync();
  shown = false; // hidden before the timer fires
  t.mock.timers.tick(150);
  assert.deepEqual(calls, ["fit", "fit", "send", "fit"]);
});

test("screen-reader mode stays off so an IME can commit punctuation (xtermjs/xterm.js#3679)", async () => {
  const { TERMINAL_OPTIONS } = await jitiJsx.import("@/components/TerminalPanel.tsx");
  assert.equal(TERMINAL_OPTIONS.screenReaderMode, false);
});
