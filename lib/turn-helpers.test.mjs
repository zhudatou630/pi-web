import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// === turn-activity.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { summarizeTurnActivity } = await jiti.import("./turn-activity.ts");

test("summarizes only tool calls that returned, by category", () => {
  const call = (id, toolName) => ({ type: "toolCall", toolCallId: id, toolName, input: {} });
  const content = [
    call("1", "bash"), call("2", "bash"), call("3", "read"), call("4", "web_search"),
    call("5", "Agent"), call("6", "grep"), call("7", "mcp__srv__lookup"), call("8", "bash"),
    call("9", "codemode"), call("10", "codemode"), call("11", "edit"), call("12", "get_subagent_result"),
    call("13", "mcp__srv__broken"), call("14", "agy_bash"), call("15", "agy_todo"),
  ];
  const results = new Map([
    ["1", { isError: false }], ["2", { isError: true }], ["3", { isError: true }],
    ["4", { isError: false }], ["5", { isError: false }], ["6", { isError: false }],
    ["7", { isError: false }], ["9", { isError: false }], ["10", { isError: true }],
    ["11", { isError: false }], ["12", { isError: false }], ["13", { isError: true }], ["14", { isError: false }],
    ["15", { isError: false }], // plan snapshots describe work, not additional actions
    // "8" never returned
  ]);
  assert.deepEqual(summarizeTurnActivity([{ content }], results), {
    commands: 3, scripts: 2, explored: true, researched: true, subagents: 1, images: 0, tools: 1, thought: false, thoughtSeconds: 0,
  });
  assert.deepEqual(summarizeTurnActivity([{ content }], undefined), {
    commands: 0, scripts: 0, explored: false, researched: false, subagents: 0, images: 0, tools: 0, thought: false, thoughtSeconds: 0,
  });
});

test("notes reasoning only when a thinking block has content", () => {
  const think = (thinking, extra = {}) => ({ type: "thinking", thinking, ...extra });
  assert.equal(summarizeTurnActivity([{ content: [think("  ")] }], undefined).thought, false);
  assert.equal(summarizeTurnActivity([{ content: [think("plan")] }], undefined).thought, true);
  assert.equal(summarizeTurnActivity([{ content: [think("", { deferred: true })] }], undefined).thought, true);
});

test("sums thinking time, falling back to the message span like the thinking row", () => {
  const think = (extra = {}) => ({ type: "thinking", thinking: "plan", ...extra });
  const activity = summarizeTurnActivity([
    { content: [think({ startedAt: 0, endedAt: 4_000 })], timestamp: 0, completedAt: 60_000 },
    { content: [think()], timestamp: 100_000, completedAt: 109_000 },
    { content: [think()] }, // no timing at all
  ], undefined);
  assert.equal(activity.thoughtSeconds, 13);
});

test("a bridge's catch-all tool counts by its ACP kind", () => {
  const call = (id, kind) => ({ type: "toolCall", toolCallId: id, toolName: "agy_tool", input: { title: "does something", kind } });
  const ok = { isError: false };
  const activity = (kind) => summarizeTurnActivity([{ content: [call("1", kind)] }], new Map([["1", ok]]));
  assert.deepEqual([activity("search").explored, activity("search").tools], [true, 0]);
  assert.deepEqual([activity("read").explored, activity("read").tools], [true, 0]);
  assert.deepEqual([activity("fetch").researched, activity("fetch").tools], [true, 0]);
  assert.deepEqual([activity("think").explored, activity("think").researched, activity("think").tools], [false, false, 1]);
  // shown with the edit glyph, but not listed as a written file when pathless: still a tool the turn used
  assert.equal(activity("move").tools, 1);
  assert.equal(activity("delete").tools, 1);
  // Path-bearing move/delete are listed as written files, not counted as generic tools.
  const moved = summarizeTurnActivity(
    [{ content: [{ type: "toolCall", toolCallId: "m1", toolName: "agy_tool", input: { title: "move", kind: "move", destination: "/repo/b.ts" } }] }],
    new Map([["m1", ok]]),
  );
  assert.equal(moved.tools, 0);
  // Legacy agy search_web records count as web research even if ACP marked them kind="search".
  const web = summarizeTurnActivity(
    [{ content: [{ type: "toolCall", toolCallId: "w1", toolName: "agy_tool", input: { title: '"foo" on Web', kind: "search", query: "foo" } }] }],
    new Map([["w1", ok]]),
  );
  assert.deepEqual([web.researched, web.explored, web.tools], [true, false, 0]);
});

test("a bridged sub-agent start counts as a subagent, its follow-ups as nothing", () => {
  const agy = (id, title) => ({ type: "toolCall", toolCallId: id, toolName: "agy_tool", input: { title, kind: "other" } });
  const content = [
    agy("1", "pi agent: review"), { type: "toolCall", toolCallId: "2", toolName: "get_subagent_result", input: {} },
    agy("3", "pi agent: get result"), agy("4", "Run some_mcp_tool"), agy("5", "agy subagent: Researcher"),
  ];
  const child = { kind: "pi-web-subagent", sessionId: "s" };
  const results = new Map([
    ["5", { isError: false, details: { agy: { name: "invoke_subagent", status: "completed" } } }],
    ["1", { isError: false, details: child }], ["2", { isError: false, details: child }],
    ["3", { isError: false, details: { kind: "pi-web-subagent-followup" } }], ["4", { isError: false }],
  ]);
  const activity = summarizeTurnActivity([{ content }], results);
  assert.deepEqual([activity.subagents, activity.tools], [2, 1]);
});
}

// === turn-changes.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { turnScopedChanges } = await jiti.import("./turn-changes.ts");

const status = (filePath) => ({ filePath, status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M", additions: 1, deletions: 0 });

test("keeps only the uncommitted files the turn wrote, and counts the rest it wrote in cwd", () => {
  const files = [status("/repo/a.ts"), status("/repo/lib/b.ts"), status("/repo/c.ts")];
  const result = turnScopedChanges(files, ["/repo/lib/b.ts", "/repo/a.ts", "/repo/committed.ts", "/tmp/outside.txt", "/repo/a.ts"], "/repo/");
  assert.deepEqual(result.files.map((file) => file.filePath), ["/repo/lib/b.ts", "/repo/a.ts"]);
  assert.equal(result.omitted, 1);
});

test("matches Windows paths whatever their slashes", () => {
  const result = turnScopedChanges([status("C:/repo/a.ts")], ["C:\\repo\\a.ts"], "C:\\repo");
  assert.equal(result.files.length, 1);
  assert.equal(result.omitted, 0);
});

test("a turn that wrote nothing lists nothing", () => {
  assert.deepEqual(turnScopedChanges([status("/repo/a.ts")], [], "/repo"), { files: [], omitted: 0 });
});
}

// === turn-routines.test.mjs ===
{
const { extractTurnCreatedRoutines } = await createJiti(import.meta.url).import("./turn-routines.ts");

test("only approved create_routine calls count as created", () => {
  const call = (id, name) => ({ type: "toolCall", toolCallId: id, toolName: "create_routine", input: { name } });
  const results = new Map([
    ["a", { role: "toolResult", toolCallId: "a", details: { created: true, routineId: "r1" } }],
    ["b", { role: "toolResult", toolCallId: "b", details: { created: false } }],
  ]);
  const content = [call("a", "Digest"), call("b", "Declined"), call("c", "Pending"), { type: "text", text: "done" }];
  assert.deepEqual(extractTurnCreatedRoutines(content, results), [{ id: "r1", name: "Digest", action: "created" }]);
});

test("includes successful updates with result names and ignores errors, failed and pending calls", () => {
  const call = (id) => ({ type: "toolCall", toolCallId: id, toolName: "routines", input: { name: "Old input" } });
  const results = new Map([
    ["a", { details: { updated: true, routineId: "r1", name: "Updated name" } }],
    ["list", { details: undefined }],
    ["b", { details: { updated: false, routineId: "r2", name: "Failed" } }],
    ["c", { isError: true, details: { updated: true, routineId: "r3", name: "Error" } }],
    ["d", { details: { updated: true } }],
  ]);
  assert.deepEqual(extractTurnCreatedRoutines(["a", "list", "b", "c", "d", "pending"].map(call), results), [
    { id: "r1", name: "Updated name", action: "updated" },
  ]);
});

test("deduplicates by routine id (older chats' update_routine too): creation wins and repeated updates use the latest name", () => {
  const content = [
    ["u1", "update_routine"], ["u2", "update_routine"], ["c1", "create_routine"],
    ["u3", "update_routine"], ["u4", "update_routine"], ["c2", "create_routine"],
  ].map(([id, toolName]) => ({ type: "toolCall", toolCallId: id, toolName, input: { name: "Created" } }));
  const results = new Map([
    ["u1", { details: { updated: true, routineId: "r1", name: "First" } }],
    ["u2", { details: { updated: true, routineId: "r2", name: "Before creation" } }],
    ["c1", { details: { created: true, routineId: "r2" } }],
    ["u3", { details: { updated: true, routineId: "r1", name: "Latest" } }],
    ["u4", { details: { updated: true, routineId: "r2", name: "After creation" } }],
    ["c2", { details: { created: true, routineId: "r2" } }],
  ]);
  assert.deepEqual(extractTurnCreatedRoutines(content, results), [
    { id: "r1", name: "Latest", action: "updated" },
    { id: "r2", name: "Created", action: "created" },
  ]);
});
}

// === turn-written-files.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { extractTurnWrittenFiles } = await jiti.import("./turn-written-files.ts");

function toolCall(toolCallId, toolName, input) {
  return { type: "toolCall", toolCallId, toolName, input };
}

function okResult(toolCallId) {
  return { role: "toolResult", toolCallId, content: [{ type: "text", text: "ok" }] };
}

function errorResult(toolCallId) {
  return { role: "toolResult", toolCallId, content: [{ type: "text", text: "boom" }], isError: true };
}

function results(...entries) {
  return new Map(entries.map((r) => [r.toolCallId, r]));
}

function paths(content, toolResults, cwd) {
  return extractTurnWrittenFiles(content, toolResults, cwd).map((f) => f.filePath);
}

test("extracts a file from a successful write tool call", () => {
  const content = [toolCall("1", "write", { file_path: "/abs/out/report.html" })];
  assert.deepEqual(paths(content, results(okResult("1"))), ["/abs/out/report.html"]);
});

test("extracts a file from a successful edit tool call using input.path", () => {
  const content = [toolCall("1", "edit", { path: "/abs/src/a.ts" })];
  assert.deepEqual(paths(content, results(okResult("1"))), ["/abs/src/a.ts"]);
});

test("accepts namespaced write/edit tool names from MCP servers", () => {
  const content = [
    toolCall("1", "write_file", { file_path: "/abs/a.txt" }),
    toolCall("2", "fs.edit", { file_path: "/abs/b.txt" }),
    toolCall("3", "str_replace_editor", { file_path: "/abs/c.txt" }),
  ];
  assert.deepEqual(
    paths(content, results(okResult("1"), okResult("2"), okResult("3"))),
    ["/abs/a.txt", "/abs/b.txt", "/abs/c.txt"],
  );
});

test("skips a tool call whose result errored", () => {
  const content = [toolCall("1", "write", { file_path: "/abs/out/report.html" })];
  assert.deepEqual(paths(content, results(errorResult("1"))), []);
});

test("skips a tool call whose result has not arrived (streaming)", () => {
  const content = [toolCall("1", "write", { file_path: "/abs/out/report.html" })];
  assert.deepEqual(paths(content, results()), []);
  assert.deepEqual(paths(content, undefined), []);
});

test("deduplicates the same file written then edited", () => {
  const content = [
    toolCall("1", "write", { file_path: "/abs/out/report.html" }),
    toolCall("2", "edit", { path: "/abs/out/report.html" }),
  ];
  assert.deepEqual(paths(content, results(okResult("1"), okResult("2"))), ["/abs/out/report.html"]);
});

test("resolves a relative path against cwd", () => {
  const content = [toolCall("1", "write", { file_path: "out/report.html" })];
  assert.deepEqual(paths(content, results(okResult("1")), "/abs"), ["/abs/out/report.html"]);
});

test("resolves extensionless and dot-prefixed filenames against cwd", () => {
  const content = [
    toolCall("1", "write", { path: "LICENSE" }),
    toolCall("2", "write", { path: ".env" }),
  ];
  assert.deepEqual(
    paths(content, results(okResult("1"), okResult("2")), "/repo"),
    ["/repo/LICENSE", "/repo/.env"],
  );
});

test("preserves path characters that have special meaning in hrefs", () => {
  const content = [
    toolCall("1", "write", { path: "release#1.md" }),
    toolCall("2", "write", { path: "query?.json" }),
    toolCall("3", "write", { path: "report.md:42" }),
  ];
  assert.deepEqual(
    paths(content, results(okResult("1"), okResult("2"), okResult("3")), "/repo"),
    ["/repo/release#1.md", "/repo/query?.json", "/repo/report.md:42"],
  );
});

test("normalizes Windows-relative tool paths against a Windows cwd", () => {
  const content = [toolCall("1", "write", { path: "src\\report.html" })];
  assert.deepEqual(
    paths(content, results(okResult("1")), "C:\\repo"),
    ["C:/repo/src/report.html"],
  );
});

test("skips non-writing tools like read and bash", () => {
  const content = [
    toolCall("1", "read", { file_path: "/abs/a.ts" }),
    toolCall("2", "bash", { command: "echo hi > /abs/a.txt" }),
  ];
  assert.deepEqual(paths(content, results(okResult("1"), okResult("2"))), []);
});

test("ignores paths that only appear in the reply text", () => {
  // A path the assistant merely writes in prose is not evidence of a write.
  const content = [
    { type: "text", text: "I saved the report to /abs/out/report.html for you." },
  ];
  assert.deepEqual(paths(content, results()), []);
});

test("lists only the file actually written, not others named in the text", () => {
  const content = [
    toolCall("1", "write", { file_path: "/abs/out/real.html" }),
    { type: "text", text: "See also /abs/out/imagined.html and /etc/passwd" },
  ];
  assert.deepEqual(paths(content, results(okResult("1"))), ["/abs/out/real.html"]);
});

test("skips a write call missing both file_path and path", () => {
  const content = [toolCall("1", "write", { content: "hi" })];
  assert.deepEqual(paths(content, results(okResult("1"))), []);
});

test("returns an empty array for an empty or text-only turn", () => {
  assert.deepEqual(paths([], results()), []);
  assert.deepEqual(paths([{ type: "text", text: "hi" }], results()), []);
});

test("apply_patch contributes the files inside its patch document", () => {
  // The tool has no file_path argument, so without reading the patch its files
  // never reach the changed-file list.
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    "-x",
    "+y",
    "*** Add File: src/b.ts",
    "+new",
    "*** Update File: src/old.ts",
    "*** Move to: src/moved.ts",
    "@@",
    "-a",
    "+b",
    "*** End Patch",
  ].join("\n");

  const files = extractTurnWrittenFiles(
    [{ type: "toolCall", toolCallId: "c1", toolName: "apply_patch", input: { patch } }],
    new Map([["c1", { role: "toolResult", toolCallId: "c1", content: [], isError: false }]]),
    "/repo",
  );

  assert.deepEqual(files.map((f) => f.filePath), [
    "/repo/src/a.ts",
    "/repo/src/b.ts",
    // A move is reported at its destination: that is where the content now is.
    "/repo/src/moved.ts",
  ]);
});

test("a failed apply_patch writes nothing", () => {
  const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch";
  const files = extractTurnWrittenFiles(
    [{ type: "toolCall", toolCallId: "c1", toolName: "apply_patch", input: { patch } }],
    new Map([["c1", { role: "toolResult", toolCallId: "c1", content: [], isError: true }]]),
    "/repo",
  );
  assert.deepEqual(files, []);
});

test("extracts destination and target paths from agy_tool move/delete calls", () => {
  const content = [
    toolCall("1", "agy_tool", { title: "move", kind: "move", path: "src/old.ts", destination: "src/new.ts" }),
    toolCall("2", "agy_tool", { title: "Move file", kind: "move", Path: "src/legacy-old.ts", DestinationPath: "src/legacy-new.ts" }),
    toolCall("3", "agy_tool", { title: "delete", kind: "delete", path: "src/gone.ts" }),
    toolCall("4", "agy_tool", { title: "search", kind: "search", path: "src/only-searched.ts" }),
  ];
  assert.deepEqual(
    paths(content, results(okResult("1"), okResult("2"), okResult("3"), okResult("4")), "/repo"),
    ["/repo/src/new.ts", "/repo/src/legacy-new.ts", "/repo/src/gone.ts"],
  );
});
}
