import assert from "node:assert/strict";
import test from "node:test";
import { parseKey } from "@earendil-works/pi-tui";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url, { tsconfigPaths: true });
const { createTerminal, shellEnvironment, getTerminalCwd, hasTerminal, killTerminal, parseProcStatTpgid, subscribeTerminal, terminalChecks, TERMINAL_RECONNECT_MS } = await jiti.import("./terminal-manager.ts");
const { GET } = await jiti.import("../app/api/terminal/[id]/events/route.ts");
const noPowerShell = () => { throw new Error("No PowerShell executable found."); };
const fakePty = (kill = () => {}) => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill });

function mockPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("an accepted app update blocks terminal creation before loading the native module", () => {
  globalThis.__piWebUpdating = true;
  try {
    const loadPty = () => assert.fail("native module must not load during update");
    assert.throws(() => createTerminal(process.cwd(), 80, 24, undefined, { loadPty }), /Pi Web is updating/);
  } finally {
    delete globalThis.__piWebUpdating;
  }
});

test("native module load failures are deferred until creation and include repair instructions", () => {
  const loadPty = () => { throw new Error("Cannot find module pty.node"); };
  assert.equal(hasTerminal("missing"), false);
  assert.throws(() => createTerminal(process.cwd(), 80, 24, undefined, { loadPty }), (error) => {
    assert.match(error.message, /native terminal module/);
    assert.match(error.message, /npm rebuild node-pty --build-from-source --ignore-scripts=false --foreground-scripts/);
    assert.match(error.message, /Cannot find module pty.node/);
    return true;
  });
});

for (const [platform, locale, expected] of [
  ["linux", {}, { LANG: "C.UTF-8" }],
  ["win32", { lang: "zh_CN.UTF-8" }, { lang: "zh_CN.UTF-8" }],
]) {
  test("terminal spawn uses the expected UTF-8 locale on " + platform, (t) => {
    mockPlatform(t, platform);
    const hostEnv = process.env;
    process.env = { ...hostEnv, ...locale };
    t.after(() => { process.env = hostEnv; });
    for (const key of Object.keys(hostEnv)) if (/^(LANG|LC_ALL|LC_CTYPE)$/i.test(key) && !Object.hasOwn(locale, key)) delete process.env[key];
    let spawned;
    const loadPty = () => ({ spawn: (_file, _args, options) => { spawned = options.env; return fakePty(); } });
    const id = createTerminal(process.cwd(), 80, 24, undefined, { loadPty, powerShellConfig: noPowerShell });
    t.after(() => killTerminal(id, true));
    assert.deepEqual(Object.fromEntries(Object.entries(spawned).filter(([key]) => /^lang$/i.test(key))), expected);
  });
}

test("Windows terminals start PowerShell as pi finds it, and cmd only without one", (t) => {
  mockPlatform(t, "win32");
  const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const cmd = "C:\\Windows\\system32\\cmd.exe";
  const comSpec = process.env.ComSpec;
  process.env.ComSpec = cmd;
  t.after(() => { if (comSpec === undefined) delete process.env.ComSpec; else process.env.ComSpec = comSpec; });
  for (const [powerShellConfig, shell] of [[() => ({ shell: pwsh, args: ["-NoProfile", "-Command"] }), pwsh], [noPowerShell, cmd]]) {
    const calls = [];
    const loadPty = () => ({ spawn: (...args) => { calls.push(args); return fakePty(); } });
    const id = createTerminal(process.cwd(), 80, 24, undefined, { loadPty, powerShellConfig });
    try { assert.deepEqual(calls[0].slice(0, 2), [shell, []]); }
    finally { killTerminal(id, true); }
  }
});

for (const platform of ["win32", "linux"]) {
  test(`terminal shutdown uses the right signals on ${platform}`, (t) => {
    mockPlatform(t, platform);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls = [];
    const pty = fakePty((...args) => calls.push(args));
    const options = { loadPty: () => ({ spawn: () => pty }), powerShellConfig: noPowerShell };
    const normal = createTerminal(process.cwd(), 80, 24, undefined, options);
    const forced = createTerminal(process.cwd(), 80, 24, undefined, options);
    assert.equal(killTerminal(normal), true);
    assert.equal(killTerminal(forced, true), true);
    const expected = platform === "win32" ? [[], []] : [[undefined], ["SIGKILL"]];
    assert.deepEqual(calls, expected);
    t.mock.timers.tick(1999);
    assert.deepEqual(calls, expected);
    t.mock.timers.tick(1);
    assert.deepEqual(calls, platform === "win32" ? expected : [...expected, ["SIGKILL"]]);
  });
}

test("native PTY starts after install and repeated creation reuses the same workspace process", (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  assert.ok(record.pty.pid > 0);
  assert.equal(getTerminalCwd(id), process.cwd());
  assert.equal(createTerminal(process.cwd(), 100, 30, id), id);
  assert.strictEqual(globalThis.__piWebTerminals.get(id), record);
  assert.throws(() => createTerminal(process.cwd() + "/other", 80, 24, id), /different workspace/);
  assert.ok(record.cleanupTimer, "unclaimed creations have a lease");
});

/** Lets an expiry waiting for its foreground check finish. */
const settle = () => new Promise((resolve) => setImmediate(resolve));
// A killed shell's exit clears its SIGKILL timer: let it happen under this test's mock timers,
// whose ids a later test's timers reuse.
const exited = (record) => record.exited || new Promise((resolve) => record.pty.onExit(resolve));

test("connected terminals outlive the grace period; only the last disconnect starts expiry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // A shell just started may still be running its profile.
  t.mock.method(terminalChecks, "runsForegroundProgram", async () => false);
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  const first = subscribeTerminal(id, () => {});
  const second = subscribeTerminal(id, () => {});
  first.unsubscribe();
  t.mock.timers.tick(TERMINAL_RECONNECT_MS * 2);
  assert.ok(hasTerminal(id));
  second.unsubscribe();
  t.mock.timers.tick(TERMINAL_RECONNECT_MS - 1);
  assert.ok(hasTerminal(id));
  const resumed = subscribeTerminal(id, () => {});
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  assert.ok(hasTerminal(id));
  resumed.unsubscribe();
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  await settle();
  assert.equal(hasTerminal(id), false);
  await exited(record);
});

test("unclaimed creations expire without requiring a browser cleanup request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(terminalChecks, "runsForegroundProgram", async () => false);
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  await settle();
  assert.equal(hasTerminal(id), false);
  await exited(record);
});

test("tpgid is read after the last parenthesis of /proc/<pid>/stat", () => {
  assert.equal(parseProcStatTpgid("4242 (zsh) S 1 4242 4242 34816 4300 4194304 0"), 4300);
  assert.equal(parseProcStatTpgid("7 (a) b (c)) S 1 7 7 34816 7 0"), 7);
  assert.ok(Number.isNaN(parseProcStatTpgid("garbage")));
});

test("a terminal without a stream is kept while a foreground program runs, then closed at the first idle check", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const kills = [];
  const pty = { ...fakePty((...args) => kills.push(args)), pid: 4242 };
  const id = createTerminal(process.cwd(), 80, 24, undefined, { loadPty: () => ({ spawn: () => pty }) });
  t.after(() => killTerminal(id, true));
  let running = true;
  const checked = [];
  t.mock.method(terminalChecks, "runsForegroundProgram", async (pid) => { checked.push(pid); return running; });
  for (let check = 0; check < 5; check++) {
    t.mock.timers.tick(TERMINAL_RECONNECT_MS);
    await settle();
  }
  assert.ok(hasTerminal(id));
  assert.deepEqual(checked, [4242, 4242, 4242, 4242, 4242]);
  assert.deepEqual(kills, []);
  running = false;
  t.mock.timers.tick(TERMINAL_RECONNECT_MS - 1);
  await settle();
  assert.equal(checked.length, 5, "rechecked only after another full grace period");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(hasTerminal(id), false);
  assert.equal(kills.length, 1);
});

test("a stream returning during the check keeps the terminal; an exited shell is not checked", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer;
  let checks = 0;
  t.mock.method(terminalChecks, "runsForegroundProgram", () => { checks++; return new Promise((resolve) => { answer = resolve; }); });
  const exits = [];
  const pty = { ...fakePty(), pid: 4242, onExit: (handler) => exits.push(handler) };
  const loadPty = () => ({ spawn: () => pty });
  const id = createTerminal(process.cwd(), 80, 24, undefined, { loadPty });
  t.after(() => killTerminal(id, true));
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  const subscription = subscribeTerminal(id, () => {});
  answer(false);
  await settle();
  assert.ok(hasTerminal(id));
  assert.equal(globalThis.__piWebTerminals.get(id).cleanupTimer, null);
  subscription.unsubscribe();
  assert.ok(globalThis.__piWebTerminals.get(id).cleanupTimer, "the next disconnect starts a fresh grace period");
  killTerminal(id, true);

  const done = createTerminal(process.cwd(), 80, 24, undefined, { loadPty });
  t.after(() => killTerminal(done, true));
  exits.at(-1)({ exitCode: 0 });
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  await settle();
  assert.equal(hasTerminal(done), false);
  assert.equal(checks, 1);
});

test("Windows has no foreground check", async () => {
  assert.equal(await terminalChecks.runsForegroundProgram(process.pid, "win32"), false);
});

for (const platform of ["linux", "darwin"]) {
  test(`a real shell is busy only while a program runs in its foreground (${platform === "linux" ? "/proc" : "ps"})`, async (t) => {
    if (process.platform === "win32" || (platform === "linux" && process.platform !== "linux")) return t.skip("no such check here");
    const check = (pid) => terminalChecks.runsForegroundProgram(pid, platform);
    const id = createTerminal(process.cwd(), 80, 24);
    t.after(() => killTerminal(id, true));
    const { pty } = globalThis.__piWebTerminals.get(id);
    let output = "";
    const stream = subscribeTerminal(id, (event) => { if (event.type === "output") output += event.data; });
    t.after(() => stream.unsubscribe());
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
    // The profile may run programs of its own; this line runs after it. The sum keeps the echo from matching.
    pty.write("echo READY_$((40 + 2))\r");
    for (let tries = 0; tries < 100 && !output.includes("READY_42"); tries++) await pause();
    assert.match(output, /READY_42/);
    // Three agreeing reads in a row, so a program starting or ending just then is not mistaken for the state.
    const until = async (wanted) => {
      let seen = 0;
      for (let tries = 0; tries < 100 && seen < 3; tries++) {
        seen = await check(pty.pid) === wanted ? seen + 1 : 0;
        if (seen < 3) await pause();
      }
      return seen === 3;
    };
    assert.ok(await until(false), "idle prompt");
    pty.write("sleep 30\r");
    assert.ok(await until(true), "foreground command");
    pty.write("\x03");
    assert.ok(await until(false), "after Ctrl+C");
    pty.write("sleep 30 &\r");
    await pause();
    assert.ok(await until(false), "a background job does not count");
    pty.write("kill %1\r");
  });
}

test("SSE resumes from Last-Event-ID and cancellation releases the connection lease", async (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  record.backlog = "old\r\nnew\r\n";
  record.offset = record.backlog.length;
  const request = new Request("http://localhost/events?after=0", { headers: { "Last-Event-ID": "5" } });
  const response = await GET(request, { params: Promise.resolve({ id }) });
  const reader = response.body.getReader();
  await reader.read();
  const replay = new TextDecoder().decode((await reader.read()).value);
  assert.match(replay, /id: 10\n/);
  assert.deepEqual(JSON.parse(replay.split("data: ")[1]), { type: "output", data: "new\r\n", offset: 10, reset: false });
  await reader.cancel();
  assert.equal(record.listeners.size, 0);
  assert.ok(record.cleanupTimer);
});

test("backlog trimming and delta replay skip split surrogate pairs without changing UTF-16 offsets", (t) => {
  const limit = 128 * 1024;
  let output;
  const pty = { ...fakePty(), onData(fn) { output = fn; } };
  const id = createTerminal(process.cwd(), 80, 24, undefined, { loadPty: () => ({ spawn: () => pty }) });
  t.after(() => killTerminal(id, true));
  const replay = (after) => {
    const stream = subscribeTerminal(id, () => {}, after);
    stream.unsubscribe();
    assert.ok(stream.output.data.isWellFormed());
    return stream.output;
  };

  const tail = "x".repeat(limit - 2);
  output("ab🚀" + tail);
  assert.deepEqual(replay(), { type: "output", data: "🚀" + tail, offset: limit + 2, reset: true });
  output("y"); // The 128 KiB cut would now start on the rocket's low surrogate.
  assert.equal(globalThis.__piWebTerminals.get(id).backlog, tail + "y");
  assert.deepEqual(replay(3), { type: "output", data: tail + "y", offset: limit + 3, reset: true });
  assert.equal(replay(4).reset, false);
  output("🚀$ ");
  assert.deepEqual(replay(limit + 3), { type: "output", data: "🚀$ ", offset: limit + 7, reset: false });
  assert.deepEqual(replay(limit + 4), { type: "output", data: "$ ", offset: limit + 7, reset: false });
  assert.equal(replay(limit + 7).data, "");
});

test("expired output cursors reset bounded history, while explicit close ends connected streams", async (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  record.backlog = "tail";
  record.offset = 100;
  const subscription = subscribeTerminal(id, () => {}, 10);
  assert.deepEqual(subscription.output, { type: "output", data: "tail", offset: 100, reset: true });
  subscription.unsubscribe();
  const response = await GET(new Request("http://localhost/events"), { params: Promise.resolve({ id }) });
  const reader = response.body.getReader();
  await reader.read();
  await reader.read();
  killTerminal(id);
  assert.match(new TextDecoder().decode((await reader.read()).value), /"type":"closed"/);
  assert.equal((await reader.read()).done, true);
  assert.equal(record.listeners.size, 0);
  assert.equal(hasTerminal(id), false);
});

test("terminal shells scrub the web password with the shared project environment helper", () => {
  for (const platform of ["linux", "win32"]) {
    const env = { PI_WEB_PASSWORD: "secret", Pi_Web_Password: "mixed", PI_USER_SETTING: "preserved", PORT: "32123", NODE_ENV: "production", NEXT_RUNTIME: "nodejs" };
    const shellEnv = shellEnvironment(env, platform);
    assert.equal(shellEnv.PI_WEB_PASSWORD, undefined);
    assert.equal(shellEnv.Pi_Web_Password, platform === "win32" ? undefined : "mixed");
    assert.equal(shellEnv.PI_USER_SETTING, "preserved");
    for (const key of ["PORT", "NODE_ENV", "NEXT_RUNTIME"]) assert.equal(shellEnv[key], undefined);
    assert.equal(env.PI_WEB_PASSWORD, "secret", "must not mutate the server environment");
  }
});

test("terminal shells do not inherit this server's update rights or Next internals", () => {
  Object.assign(process.env, { PI_WEB_CAN_UPDATE: "1", PI_WEB_UPDATE_BLOCKED: "readonly", __NEXT_PRIVATE_ORIGIN: "http://x", PI_WEB_HOSTNAME: "h" });
  try {
    const env = shellEnvironment();
    assert.equal(env.PI_WEB_CAN_UPDATE, undefined);
    assert.equal(env.PI_WEB_UPDATE_BLOCKED, undefined);
    assert.equal(env.__NEXT_PRIVATE_ORIGIN, undefined);
    assert.equal(env.PI_WEB_HOSTNAME, "h");
  } finally {
    for (const key of ["PI_WEB_CAN_UPDATE", "PI_WEB_UPDATE_BLOCKED", "__NEXT_PRIVATE_ORIGIN", "PI_WEB_HOSTNAME"]) delete process.env[key];
  }
});

// terminal-input
{
// terminal-input
const { asBracketedPaste, toTerminalKeyData } = await import("./terminal-input.ts");

function key(keyValue, modifiers = {}) {
  return { key: keyValue, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...modifiers };
}

test("forwards legacy Ctrl+Space, slash and minus controls", () => {
  for (const [value, expected] of [[" ", "\x00"], ["/", "\x1f"], ["-", "\x1f"]]) {
    assert.equal(toTerminalKeyData(key(value, { ctrlKey: true })), expected);
  }
});

test("navigation keys retain every xterm modifier combination", () => {
  const navigation = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F",
    Insert: "2~", Delete: "3~", PageUp: "5~", PageDown: "6~" };
  for (let bits = 1; bits <= 7; bits++) {
    const modifiers = { shiftKey: Boolean(bits & 1), altKey: Boolean(bits & 2), ctrlKey: Boolean(bits & 4) };
    for (const [name, code] of Object.entries(navigation)) {
      const expected = code.endsWith("~") ? `\x1b[${code.slice(0, -1)};${bits + 1}~` : `\x1b[1;${bits + 1}${code}`;
      assert.equal(toTerminalKeyData(key(name, modifiers)), expected, `${name}: ${bits}`);
    }
  }
});

test("maps navigation and editing keys to terminal sequences", () => {
  assert.equal(toTerminalKeyData(key("ArrowDown")), "\x1b[B");
  assert.equal(toTerminalKeyData(key("Home")), "\x1b[H");
  assert.equal(toTerminalKeyData(key("Delete")), "\x1b[3~");
  assert.equal(toTerminalKeyData(key("Tab", { shiftKey: true })), "\x1b[Z");
  assert.equal(toTerminalKeyData(key("Enter", { shiftKey: true })), "\x1b[13;2u");
});

test("maps legacy control and alt keys used by pi-tui", () => {
  assert.equal(toTerminalKeyData(key("c", { ctrlKey: true })), "\x03");
  assert.equal(toTerminalKeyData(key("]", { ctrlKey: true })), "\x1d");
  assert.equal(toTerminalKeyData(key("ArrowLeft", { altKey: true })), "\x1b[1;3D");
  assert.equal(toTerminalKeyData(key("x", { altKey: true })), "\x1bx");
  assert.equal(toTerminalKeyData(key("v", { ctrlKey: true })), null);
  assert.equal(toTerminalKeyData(key("x", { metaKey: true })), null);
});

test("leaves printable text to the text input and wraps pasted text", () => {
  assert.equal(toTerminalKeyData(key("a")), null);
  assert.equal(toTerminalKeyData(key(" ")), null);
  assert.equal(asBracketedPaste("first\nsecond"), "\x1b[200~first\nsecond\x1b[201~");
  // Markers inside the text would end the paste early, including one that removal rejoins.
  assert.equal(asBracketedPaste("a\x1b[201~b\x1b[200~c\x1b[20\x1b[201~1~d"), "\x1b[200~abcd\x1b[201~");
  assert.equal(asBracketedPaste(""), "\x1b[200~\x1b[201~");
  const nested = `${"\x1b[20".repeat(50_000)}${"1~".repeat(50_000)}`;
  assert.equal(asBracketedPaste(`a${nested}b`), "\x1b[200~ab\x1b[201~");
});

// terminal-extra-keys
const {
  applyTerminalModifiers,
  NO_TERMINAL_MODIFIERS,
  terminalExtraKeySequence,
} = await jiti.import("./terminal-extra-keys.ts");

const ctrl = { ctrl: true, alt: false };
const alt = { ctrl: false, alt: true };
const both = { ctrl: true, alt: true };

test("cursor keys follow xterm's normal and application cursor modes", () => {
  assert.equal(terminalExtraKeySequence("ArrowUp", NO_TERMINAL_MODIFIERS, false), "\x1b[A");
  assert.equal(terminalExtraKeySequence("ArrowLeft", NO_TERMINAL_MODIFIERS, false), "\x1b[D");
  assert.equal(terminalExtraKeySequence("Home", NO_TERMINAL_MODIFIERS, false), "\x1b[H");
  assert.equal(terminalExtraKeySequence("ArrowDown", NO_TERMINAL_MODIFIERS, true), "\x1bOB");
  assert.equal(terminalExtraKeySequence("End", NO_TERMINAL_MODIFIERS, true), "\x1bOF");
});

test("modified cursor and page keys carry xterm's modifier parameter", () => {
  assert.equal(terminalExtraKeySequence("ArrowRight", ctrl, true), "\x1b[1;5C");
  assert.equal(terminalExtraKeySequence("ArrowUp", alt, false), "\x1b[1;3A");
  assert.equal(terminalExtraKeySequence("Home", both, false), "\x1b[1;7H");
  assert.equal(terminalExtraKeySequence("PageUp", NO_TERMINAL_MODIFIERS, false), "\x1b[5~");
  assert.equal(terminalExtraKeySequence("PageDown", ctrl, false), "\x1b[6;5~");
});

test("Escape, Tab and the character keys take ALT as an ESC prefix", () => {
  assert.equal(terminalExtraKeySequence("Escape", NO_TERMINAL_MODIFIERS, false), "\x1b");
  assert.equal(terminalExtraKeySequence("Escape", alt, false), "\x1b\x1b");
  assert.equal(terminalExtraKeySequence("Tab", NO_TERMINAL_MODIFIERS, false), "\t");
  assert.equal(terminalExtraKeySequence("Tab", alt, false), "\x1b\t");
  assert.equal(terminalExtraKeySequence("/", NO_TERMINAL_MODIFIERS, false), "/");
  assert.equal(terminalExtraKeySequence("-", alt, false), "\x1b-");
  assert.equal(terminalExtraKeySequence("/", ctrl, false), "\x1f");
});

test("custom panel extra keys are understood by pi-tui", () => {
  for (const [key, name] of [
    ["ArrowUp", "up"], ["ArrowDown", "down"], ["ArrowLeft", "left"], ["ArrowRight", "right"],
    ["Home", "home"], ["End", "end"], ["PageUp", "pageUp"], ["PageDown", "pageDown"],
  ]) {
    for (const [modifiers, prefix] of [[NO_TERMINAL_MODIFIERS, ""], [ctrl, "ctrl+"], [alt, "alt+"], [both, "ctrl+alt+"]]) {
      assert.equal(parseKey(terminalExtraKeySequence(key, modifiers, false)), prefix + name);
    }
  }
  for (const [key, name] of [["Escape", "escape"], ["Tab", "tab"], ["/", "/"], ["-", "-"]]) {
    assert.equal(parseKey(terminalExtraKeySequence(key, NO_TERMINAL_MODIFIERS, false)), name);
  }
  assert.equal(parseKey(applyTerminalModifiers("c", ctrl)), "ctrl+c");
  assert.equal(parseKey(applyTerminalModifiers("x", alt)), "alt+x");
});

test("a one-shot modifier changes one typed character only", () => {
  assert.equal(applyTerminalModifiers("c", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("C", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("[", ctrl), "\x1b");
  assert.equal(applyTerminalModifiers(" ", ctrl), "\x00");
  assert.equal(applyTerminalModifiers("x", alt), "\x1bx");
  assert.equal(applyTerminalModifiers("x", both), "\x1b\x18");
  assert.equal(applyTerminalModifiers("ab", ctrl), "ab");
  assert.equal(applyTerminalModifiers("é", alt), "\x1bé");
  assert.equal(applyTerminalModifiers("c", NO_TERMINAL_MODIFIERS), "c");
});

// terminal-touch-paste
const {
  attachTouchPaste,
  terminalPasteListener,
  TOUCH_PASTE_CLASS,
  TOUCH_PASTE_HELD_CLASS,
  touchPastePosition,
} = await jiti.import("./terminal-touch-paste.ts");

function fakeElement() {
  const classes = new Set();
  const style = new Map();
  return Object.assign(new EventTarget(), {
    classes,
    styles: style,
    style: { setProperty: (name, value) => style.set(name, value) },
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    getBoundingClientRect: () => ({ left: 10, top: 100 }),
  });
}

function touchStart(...touches) {
  return Object.assign(new Event("touchstart"), { touches });
}

test("touch paste centres the 44px text box under the finger, relative to xterm's screen", () => {
  assert.deepEqual(touchPastePosition({ clientX: 110, clientY: 250 }, { left: 10, top: 100 }), { x: 78, y: 128 });
});

test("a one-finger touch holds the text box under the finger until typing, a paste or blur", async () => {
  const root = fakeElement();
  const textarea = fakeElement();
  const detach = attachTouchPaste(root, fakeElement(), textarea);
  assert.ok(root.classes.has(TOUCH_PASTE_CLASS));
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  assert.ok(root.classes.has(TOUCH_PASTE_HELD_CLASS));
  assert.equal(root.styles.get("--touch-paste-x"), "28px");
  assert.equal(root.styles.get("--touch-paste-y"), "18px");
  for (const type of ["keydown", "compositionstart", "input", "blur"]) {
    root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
    textarea.dispatchEvent(new Event(type));
    assert.ok(!root.classes.has(TOUCH_PASTE_HELD_CLASS), type);
  }
  // The menu's paste event must still find the text box; it goes back right after.
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  textarea.dispatchEvent(new Event("paste"));
  assert.ok(root.classes.has(TOUCH_PASTE_HELD_CLASS));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(!root.classes.has(TOUCH_PASTE_HELD_CLASS));
  // Two fingers (a pinch) are no press-and-hold.
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }, { clientX: 90, clientY: 140 }));
  assert.ok(!root.classes.has(TOUCH_PASTE_HELD_CLASS));
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  detach();
  assert.equal(root.classes.size, 0);
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  assert.equal(root.classes.size, 0, "detached");
});

test("text pastes never stay in the hidden textarea, and bracketed-paste markers are stripped", () => {
  const pasted = [];
  const listener = terminalPasteListener((text) => pasted.push(text));
  const paste = (text) => {
    const event = new Event("paste", { cancelable: true });
    let stopped = false;
    event.stopImmediatePropagation = () => { stopped = true; };
    event.clipboardData = { getData: (type) => (type === "text/plain" ? text : "") };
    listener(event);
    return { prevented: event.defaultPrevented, stopped };
  };
  assert.deepEqual(paste("secret"), { prevented: true, stopped: false }, "xterm still sends it");
  assert.deepEqual(pasted, []);
  assert.deepEqual(paste("a\x1b[201~b"), { prevented: true, stopped: true });
  assert.deepEqual(pasted, ["ab"]);
  assert.deepEqual(paste(""), { prevented: false, stopped: false }, "a file paste is left alone");
});
}
