import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// tool-clock
const { applyToolClockEvent, endedToolClocks, NO_TOOL_CLOCKS, toolClockMs, withoutToolClock } = await jiti.import("./tool-clock.ts");
const start = (id, elapsedMs) => ({ type: "tool_execution_start", toolCallId: id, elapsedMs });
const end = (id, durationMs) => ({ type: "tool_execution_end", toolCallId: id, durationMs });

test("parallel tools count from their own starts and freeze at the SDK time before batch results arrive", () => {
  let clocks = applyToolClockEvent(NO_TOOL_CLOCKS, start("first"), 1000);
  clocks = applyToolClockEvent(clocks, start("second"), 6000);
  assert.equal(toolClockMs(clocks.get("first"), 7000), 6000);
  assert.equal(toolClockMs(clocks.get("second"), 7000), 1000);
  clocks = applyToolClockEvent(clocks, end("second", 1200), 8000);
  assert.equal(toolClockMs(clocks.get("second"), 999999), 1200);
  assert.equal(toolClockMs(clocks.get("first"), 9000), 8000);
  clocks = withoutToolClock(clocks, "second");
  assert.equal(clocks.has("second"), false);
  assert.equal(withoutToolClock(clocks, "missing"), clocks);
});
test("reconnect replaces running clocks from elapsed replay but preserves frozen batch calls", () => {
  let clocks = applyToolClockEvent(NO_TOOL_CLOCKS, start("running"), 1000);
  clocks = applyToolClockEvent(clocks, end("ended", 4200), 6000);
  clocks = endedToolClocks(clocks);
  assert.deepEqual([...clocks], [["ended", { durationMs: 4200 }]]);
  clocks = applyToolClockEvent(clocks, start("running", 37400), 500);
  assert.equal(toolClockMs(clocks.get("running"), 1000), 37900);
  assert.equal(applyToolClockEvent(clocks, start("running", 0), 999), clocks);
  assert.equal(toolClockMs(clocks.get("ended"), 999999), 4200);
  assert.equal(endedToolClocks(NO_TOOL_CLOCKS), NO_TOOL_CLOCKS);
});
test("missing or invalid durations do not create bad clocks; nested calls and updates leave them alone", () => {
  for (const elapsed of [undefined, -1, NaN, Infinity, "12"]) {
    const clocks = applyToolClockEvent(NO_TOOL_CLOCKS, start("tool", elapsed), 1000);
    assert.deepEqual(clocks.get("tool"), { startedAt: 1000 });
    assert.equal(toolClockMs(clocks.get("tool"), 0), 0);
    assert.equal(applyToolClockEvent(clocks, end("tool", elapsed), 3000).size, 0);
  }
  assert.equal(applyToolClockEvent(NO_TOOL_CLOCKS, { ...start("nested"), parentToolCallId: "parent" }, 1), NO_TOOL_CLOCKS);
  assert.equal(applyToolClockEvent(NO_TOOL_CLOCKS, { type: "tool_execution_update", toolCallId: "tool" }, 1), NO_TOOL_CLOCKS);
  assert.equal(applyToolClockEvent(NO_TOOL_CLOCKS, start(undefined), 1), NO_TOOL_CLOCKS);
});

// tool-names
const { displayToolName, toolPresentation } = await jiti.import("./tool-names.ts");

test("MCP tool names display as server/tool", () => {
  for (const [name, label] of [["mcp__github__search_code", "github/search_code"], ["mcp__my-srv__get__x", "my-srv/get__x"], ["read", "read"]]) {
    assert.equal(displayToolName(name), label);
  }
});

test("bridge mirrors show as the built-in, tagged with their source", () => {
  const agy = (label, as) => ({ label, source: "agy", as });
  for (const [name, input, expected] of [
    ["agy_bash", { command: "ls" }, agy("bash", "bash")],
    ["agy_read", undefined, agy("read", "read")],
    ["agy_tool", { title: "Web search", kind: "fetch", query: "pi" }, agy("Web search", "fetch")],
    ["agy_tool", { title: "Think", kind: "think" }, agy("Think", "agy_tool")],
    ["agy_tool", {}, { label: "agy_tool", as: "agy_tool" }],
    ["agy_todo", undefined, { label: "agy_todo", as: "agy_todo" }],
    ["mcp__fs__read", undefined, { label: "fs/read", as: "mcp__fs__read" }],
    ["read", undefined, { label: "read", as: "read" }],
    // Legacy web search and MCP titles normalize for display and activity grouping.
    ["agy_tool", { title: '"\"market timing\" OR \"CPPI\"" on Web', kind: "search", query: '"market timing" OR "CPPI"' }, agy("web_search", "fetch")],
    ["agy_tool", { title: "Run mcp_my_server_9f9e3b21_search_code", kind: "other" }, agy("my_server/search_code", "mcp__agy")],
    ["agy_tool", { title: "docs/lookup", kind: "mcp" }, agy("docs/lookup", "mcp__agy")],
    // A search-shaped title must not disguise a mutating ACP kind as fetch.
    ["agy_tool", { title: '"foo" on Web', kind: "delete" }, agy('"foo" on Web', "edit")],
  ]) assert.deepEqual(toolPresentation(name, input), expected, name);
});

// tool-preset-preference
const { getPreferredToolPreset, setPreferredToolPreset } = await jiti.import("./tool-preset-preference.ts");
const { TOOL_PRESET_VALUES } = await jiti.import("./tool-presets.ts");

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem(key) { return values.get(key) ?? null; }, setItem(key, value) { values.set(key, value); }, };
}

test("defaults missing or invalid preferences to the configured preset", () => {
  assert.equal(getPreferredToolPreset(createStorage()), "configured");
  assert.equal( getPreferredToolPreset(createStorage({ "pi-tool-preset": "legacy-value" })), "configured");
});

test("round-trips every supported tool preset", () => {
  const storage = createStorage();
  for (const preset of TOOL_PRESET_VALUES) {
    setPreferredToolPreset(preset, storage);
    assert.equal(storage.values.get("pi-tool-preset"), preset);
    assert.equal(getPreferredToolPreset(storage), preset);
  }
});

test("falls back safely when browser storage is unavailable", () => {
  const unavailable = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, };
  assert.equal(getPreferredToolPreset(unavailable), "configured");
  assert.doesNotThrow(() => setPreferredToolPreset("full", unavailable));
  assert.equal(getPreferredToolPreset(null), "configured");
  assert.doesNotThrow(() => setPreferredToolPreset("full", null));
});

test("falls back when accessing window.localStorage throws", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const blockedWindow = {};
  Object.defineProperty(blockedWindow, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); }, });
  Object.defineProperty(globalThis, "window", { configurable: true, value: blockedWindow, });
  try {
    assert.equal(getPreferredToolPreset(), "configured");
    assert.doesNotThrow(() => setPreferredToolPreset("full"));
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  }
});

// tool-presets
const {
  PRESET_DEFAULT,
  PRESET_FULL,
  PRESET_NONE,
  PRESET_READ_ONLY,
  getPresetFromTools,
  getToolNamesForPreset,
  exactToolPreset,
} = await jiti.import("./tool-presets.ts");

const BUILTIN_NAMES = ["bash", "powershell", "read", "edit", "write", "grep", "find", "ls"];

function toolEntries(activeNames, customNames = []) {
  const active = new Set(activeNames);
  return [...BUILTIN_NAMES, ...customNames].map((name) => ({ name, description: name, active: active.has(name), }));
}

test("maps every tool preset to its built-in tools", () => {
  assert.deepEqual(getToolNamesForPreset("none"), PRESET_NONE);
  assert.deepEqual(getToolNamesForPreset("read-only"), PRESET_READ_ONLY);
  assert.deepEqual(getToolNamesForPreset("default"), PRESET_DEFAULT);
  assert.deepEqual(getToolNamesForPreset("full"), PRESET_FULL);
  assert.deepEqual(PRESET_READ_ONLY, ["read", "grep", "find", "ls"]);
});

test("recognizes presets while ignoring active custom tools", () => {
  const customNames = ["web_search", "delegate"];
  assert.equal(getPresetFromTools(toolEntries([], customNames)), "none");
  assert.equal( getPresetFromTools(toolEntries([...PRESET_READ_ONLY, ...customNames], customNames)), "read-only");
  assert.equal( getPresetFromTools(toolEntries([...PRESET_DEFAULT, ...customNames], customNames)), "default");
  assert.equal( getPresetFromTools(toolEntries([...PRESET_FULL, ...customNames], customNames)), "full");
});

test("returns fresh tool arrays that callers can safely modify", () => {
  const names = getToolNamesForPreset("read-only");
  names.push("custom");
  assert.deepEqual(getToolNamesForPreset("read-only"), PRESET_READ_ONLY);
});

test("recognizes PowerShell as the shell in standard presets", () => {
  assert.equal( getPresetFromTools(toolEntries(["read", "powershell", "edit", "write"])), "default");
  assert.equal( getPresetFromTools(toolEntries(["powershell", "read", "edit", "write", "grep", "find", "ls"])), "full");
});

test("exactToolPreset never rounds a custom subset up to a preset", () => {
  assert.equal(exactToolPreset(undefined), "configured");
  assert.equal(exactToolPreset([]), "none");
  assert.equal(exactToolPreset(["ls", "find", "grep", "read"]), "read-only");
  assert.equal(exactToolPreset(["write", "edit", "bash", "read"]), "default");
  assert.equal(exactToolPreset(["read"]), null);
  assert.equal(exactToolPreset(["read", "powershell", "edit", "write"]), null);
});

// tool-preview
const { getToolPreview } = await jiti.import("./tool-preview.ts");

const preview = (input) => getToolPreview({ input });
test("tool preview truncation never leaves half of an emoji", () => {
  for (const text of ["x".repeat(119) + "💡tail", "💡".repeat(61)]) {
    for (const input of [{ command: text }, { other: text }, { nested: { value: text } }, { nested: [{ value: text }, { value: "tail" }] }]) {
      const result = preview(input).text;
      assert.equal(result.isWellFormed(), true);
      assert.ok(result.length > 0 && result.length <= 120);
    }
  }
});

test("tool headers prefer the search, preserve path metadata, and read nested arguments", () => {
  assert.deepEqual(preview({ pattern: "TODO", path: "src" }), { text: "TODO" });
  assert.deepEqual(preview({ query: "find me", path: "src" }), { text: "find me" });
  assert.deepEqual(preview({ path: "/long/path/a.ts" }), { text: "/long/path/a.ts", path: "/long/path/a.ts" });
  assert.deepEqual(preview({ command: ["bash", "-lc", "ls"] }), { text: "bash -lc ls" });
  assert.deepEqual(preview({ questions: [{ question: "Which?" }, { question: "Why?" }] }), { text: "Which?, Why?" });
  assert.deepEqual(preview({ nested: [{ task: "work" }], description: "Audit" }), { text: "Audit" });
  assert.deepEqual(preview({ empty: {}, ids: [1, 2, 3] }), { text: "1, 2, 3" });
  assert.deepEqual(preview({ command: {}, path: "file" }), { text: "file", path: "file" });
  assert.deepEqual(preview({ empty: [] }), { text: "" });
  const cycle = {}; cycle.self = cycle;
  assert.deepEqual(preview(cycle), { text: "" });
  assert.equal(preview({ x: "x".repeat(300) }).text.length, 120);
});

test("command previews drop only a leading cd into the session cwd", () => {
  const cmd = (command, cwd = "/root/app") => getToolPreview({ input: { command } }, cwd).text;
  assert.equal(cmd("cd /root/app && git status"), "git status");
  assert.equal(cmd("cd /root/app/ ; ls"), "ls");
  assert.equal(cmd(`cd "/root/app" && ls`), "ls");
  assert.equal(cmd("cd /root/app && ls", "/root/app/"), "ls");
  assert.equal(cmd("cd /root/app-wt && ls"), "cd /root/app-wt && ls");
  assert.equal(cmd("cd /root/app/sub && ls"), "cd /root/app/sub && ls");
  assert.equal(cmd("cd /root/app && "), "cd /root/app && ");
  assert.equal(getToolPreview({ input: { command: "cd /root/app && ls" } }).text, "cd /root/app && ls");
  assert.equal(getToolPreview({ input: { pattern: "cd /root/app && x" } }, "/root/app").text, "cd /root/app && x");
});

test("a catch-all's preview skips what its title and icon already show", () => {
  const agy = (input) => getToolPreview({ toolName: "agy_tool", input });
  assert.deepEqual(agy({ description: "review a.ts", model: "claude/opus", title: "pi agent: review a.ts", kind: "other" }), { text: "claude/opus" });
  assert.deepEqual(agy({ title: "Run something", kind: "other" }), { text: "" });
  assert.deepEqual(agy({ query: "pi", title: "Search pi", kind: "search" }), { text: "" });
  assert.deepEqual(
    agy({ query: '"market timing" OR "CPPI"', title: '"\\"market timing\\" OR \\"CPPI\\"" on Web', kind: "search" }),
    { text: '"market timing" OR "CPPI"' },
  );
  assert.deepEqual( agy({ title: '"\\"alpha\\" beta" on Web', kind: "search" }), { text: '"alpha" beta' });
  assert.deepEqual(
    agy({ path: "/repo/old.ts", destination: "/repo/new.ts", title: "move", kind: "move" }),
    { text: "/repo/new.ts", path: "/repo/new.ts" },
  );
  assert.deepEqual(
    agy({ Path: "/repo/old.ts", DestinationPath: "/repo/legacy-new.ts", title: "Move file", kind: "move" }),
    { text: "/repo/legacy-new.ts", path: "/repo/legacy-new.ts" },
  );
  // Even when the title repeats the destination or another preview key is present, keep `path` pointing at the destination.
  assert.deepEqual(
    agy({ path: "/repo/old.ts", destination: "/repo/new.ts", title: "Move to /repo/new.ts", kind: "move" }),
    { text: "", path: "/repo/new.ts" },
  );
  assert.deepEqual(
    agy({ pattern: "*.ts", destination: "/repo/new.ts", title: "move", kind: "move" }),
    { text: "/repo/new.ts", path: "/repo/new.ts" },
  );
  assert.deepEqual(getToolPreview({ toolName: "mcp__x", input: { title: "Doc", kind: "k" } }), { text: "Doc" });
});

// custom-ui-terminal
const {
  createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS, DEFAULT_CUSTOM_UI_ROWS, NO_TERMINAL_HANDOVER,
} = await import("./custom-ui-terminal.ts");

test("headless custom UI exposes stable terminal dimensions", () => {
  const tui = createHeadlessCustomUiTui(() => {});
  assert.deepEqual(tui.terminal, {
    columns: DEFAULT_CUSTOM_UI_COLUMNS,
    rows: DEFAULT_CUSTOM_UI_ROWS,
    kittyProtocolActive: false,
  });
  // The size and the methods stay as given.
  assert.throws(() => { tui.terminal.columns = 1; }, TypeError);
  assert.throws(() => { tui.requestRender = () => {}; }, TypeError);
});

test("headless custom UI leaves room for an extension's own state, as pi's TUI does", () => {
  const tui = createHeadlessCustomUiTui(() => {});
  // gentle-pi's sidebar: `terminal[Symbol.for(...)] ??= state` threw on a frozen terminal.
  const key = Symbol.for("gentle-pi.experimental-sidebar.state");
  tui.terminal[key] ??= { active: false };
  assert.deepEqual(tui.terminal[key], { active: false });
  tui.cache = 1;
  assert.equal(tui.cache, 1);
});

test("headless custom UI drops raw terminal writes and remembers the hardware cursor", () => {
  let renders = 0;
  const tui = createHeadlessCustomUiTui(() => { renders += 1; });
  // pi-permission-system's prompt notification: an escape sequence the page has no use for.
  assert.equal(tui.terminal.write("\u001b]9;Permission needed\u0007"), undefined);
  // pi-goal-x's dialogs save the cursor, hide it, and restore it on dispose.
  assert.equal(tui.getShowHardwareCursor(), false);
  tui.setShowHardwareCursor(true);
  assert.equal(tui.getShowHardwareCursor(), true);
  tui.setShowHardwareCursor(false);
  assert.equal(tui.getShowHardwareCursor(), false);
  assert.equal(renders, 0);
});

test("headless custom UI supports plugin rendering and render requests", () => {
  let renders = 0;
  const tui = createHeadlessCustomUiTui(() => { renders += 1; }, 80, 24);
  const pluginComponent = { render: (width) => [`${width}:${tui.terminal.columns}x${tui.terminal.rows}`] };
  assert.deepEqual(pluginComponent.render(80), ["80:80x24"]);
  tui.requestRender();
  assert.equal(renders, 1);
});

test("headless custom UI refuses terminal handover", () => {
  const tui = createHeadlessCustomUiTui(() => {});
  for (const method of ["stop", "start"]) {
    assert.throws(() => tui[method](), { message: NO_TERMINAL_HANDOVER });
  }
});

// read-only-tool-guard
const { readOnlyToolGuard } = await jiti.import("./read-only-tool-guard.ts");

function guard(active) {
  let handler;
  readOnlyToolGuard({
    on: (_event, fn) => { handler = fn; },
    getActiveTools: () => active,
    getAllTools: () => [
      { name: "mcp__gh__get_issue", annotations: { readOnlyHint: true } },
      { name: "mcp__gh__delete_repo", annotations: {} },
    ],
  });
  return (toolName) => handler({ type: "tool_call", toolName, toolCallId: "1", input: {} })?.block === true;
}

test("read-only sessions run no MCP tool, whatever the server claims", () => {
  const readOnly = guard(["read", "grep", "codemode"]);
  assert.equal(readOnly("mcp__gh__get_issue"), true, "readOnlyHint is not trusted");
  assert.equal(readOnly("mcp__gh__delete_repo"), true);
  assert.equal(readOnly("read"), false);
  assert.equal(readOnly("read_mcp_resource"), false);
  const writable = guard(["read", "bash", "codemode"]);
  assert.equal(writable("mcp__gh__delete_repo"), false);
});
