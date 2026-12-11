// Pure helpers: level mapping, diff, anchors, replay, redaction, real agy tool shapes, turn phases.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BindingStore, inputHash, matchBinding, newInputs, parentSessionHints, splitFresh, type BindingFile } from "../src/bindings.ts";
import { mapThinkingLevel, toPiModels, SEED_CATALOG } from "../src/catalog.ts";
import { redact } from "../src/debug.ts";
import { isSubagentTool, mergeToolUpdate, mirrorCall, mirrorResult, unifiedDiff } from "../src/mirror.ts";
import { historyTranscript, inputsToBlocks, promptHash, REPLAY_MAX_CHARS, type AcpBlock } from "../src/replay.ts";
import { AcpProcess } from "../src/acp.ts";
import { AcpSession, Runtime } from "../src/runtime.ts";
import { dispatchesBackgroundAgent, TIMING, Turn } from "../src/turn.ts";
import { readAccount, readSpend, usageReport, type Spend } from "../src/usage.ts";

test("only subagent start/resume tool names get subagent cards", () => {
  assert.equal(isSubagentTool("mcp_pi_Agent"), true);
  assert.equal(isSubagentTool("mcp_pi_9f9e3b21_Agent"), true);
  assert.equal(isSubagentTool("mcp_pi_0123456789abcdef_Agent"), true);
  assert.equal(isSubagentTool("mcp_pi_subagent"), false);
  for (const name of ["abort_subagent", "steer_subagent", "get_subagent_result"]) {
    assert.equal(isSubagentTool(`mcp_pi_${name}`), false);
    assert.equal(isSubagentTool(`mcp_pi_9f9e3b21_${name}`), false);
  }
});

test("only the relay's follow-up tools are marked as follow-ups", async () => {
  const kind = async (name: string) => (await mirrorResult(mergeToolUpdate(undefined, { name, kind: "other", status: "completed" }))).details.kind;
  assert.equal(await kind("mcp_pi_9f9e3b21_get_subagent_result"), "pi-web-subagent-followup");
  assert.equal(await kind("mcp_pi_abort_subagent"), "pi-web-subagent-followup");
  assert.equal(await kind("mcp_pi_9f9e3b21_Agent"), undefined);
  assert.equal(await kind("mcp_other_get_subagent_result"), undefined);
});

test("large write and edit mirrors bound their previews without duplicating the result", async () => {
  const body = "x".repeat(40_001);
  const diff = { type: "diff", path: "file", oldText: "", newText: body };
  const tool = mergeToolUpdate(undefined, { kind: "edit", content: [diff] });
  const preview = (text: string, limit: number) => text.slice(0, limit) + "\n… (truncated, 40001 chars total; open the file to view all)";
  assert.equal(mirrorCall(tool).args.content, preview(body, 32_000));
  assert.equal((await mirrorResult(tool)).details.patch, undefined);
  diff.oldText = "y".repeat(body.length);
  assert.deepEqual(mirrorCall(tool).args, { path: "file", oldText: preview(diff.oldText, 24_000), newText: preview(body, 24_000) });
  const result = await mirrorResult(tool);
  assert.equal(result.details.patch, undefined);
  assert.match(result.content[0].text, /diff omitted: \d+ chars/);
});

test("clipped mirror text preserves UTF-16 code units even at a split emoji", async () => {
  const body = "a".repeat(19_999) + "😀" + "z".repeat(19_999);
  for (const kind of ["read", "execute"]) {
    const r = await mirrorResult(mergeToolUpdate(undefined, { kind, rawOutput: { output: body } }));
    const text = r.content[0].text;
    if (kind === "read") assert.ok(text.startsWith(body.slice(0, 20_000)));
    else assert.ok(text.endsWith(body.slice(-20_000)));
  }
});

test("image retry keys distinguish bytes, metadata, order and transcript, and match pre-upgrade failures", () => {
  const img = { type: "image", mimeType: "image/png", data: "AQI=" } as const;
  const text = { type: "text", text: "look" } as const;
  const blocks = [text, img];
  const key = promptHash("history", blocks);
  assert.equal(promptHash("history", blocks, key), key);
  for (const changed of [[img, text], [text, { ...img, data: "AQM=" }], [text, { ...img, mimeType: "image/jpeg" }], [{ ...text, text: "again" }, img]] satisfies AcpBlock[][]) {
    assert.notEqual(promptHash("history", changed, key), key);
  }
  assert.notEqual(promptHash("other history", blocks, key), key);
  const old = inputHash(JSON.stringify(["history", blocks]));
  assert.notEqual(key, old, "new image prompts use the compact fingerprint");
  assert.equal(promptHash("history", blocks, old), old);
  assert.equal(promptHash("", [text]), inputHash(JSON.stringify(["", [text]])));
});

test("card previews use business keys, read ranges, and normalized empty command output", async () => {
  const tool = mergeToolUpdate(undefined, { kind: "search", title: "Search", rawInput: { Query: "needle", SearchPath: "/src" } });
  const { args } = mirrorCall(tool);
  assert.deepEqual(Object.keys(args), ["query", "path", "title", "kind"]);
  assert.equal(args.query, "needle");
  assert.equal(args.path, "/src");
  assert.deepEqual(mirrorCall({ ...tool, kind: "read", rawInput: { Path: "f", StartLine: 2, EndLine: 5 } }).args, { path: "f", startLine: 2, endLine: 5 });
  const result = await mirrorResult({ ...tool, kind: "execute", rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nNo output from the command.\n" } });
  assert.equal(result.content[0].text, "(no output)");
});

test("loaded bindings stay cached without the disk file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bindings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  new BindingStore(dir).save({ v: 1, piSessionId: "chat", bindings: [] });
  const store = new BindingStore(dir);
  const loaded = store.load("chat");
  fs.unlinkSync(path.join(dir, "chat.json"));
  assert.equal(store.load("chat"), loaded);
});

test("session lookup stops on the matching page", async () => {
  const rt = Object.create(Runtime.prototype);
  let calls = 0;
  const proc = { request: async () => { calls++; return { sessions: [{ sessionId: "target" }], nextCursor: "more" }; } };
  assert.equal(await rt.hasSessionId(proc, "target"), true);
  assert.equal(calls, 1);
});

test("ACP frames several lines per chunk and keeps the partial tail", () => {
  const proc = Object.create(AcpProcess.prototype);
  const frames: number[] = [];
  Object.assign(proc, { buf: "", opts: { debug: { write() {} } }, dispatch: (msg: number) => frames.push(msg) });
  proc.onStdout("1\n2\n3");
  proc.onStdout("4\n");
  assert.deepEqual(frames, [1, 2, 34]);
});

test("AcpProcess.request routes synchronous send errors through onSettled and clears pending", async () => {
  const proc = Object.create(AcpProcess.prototype);
  Object.assign(proc, {
    exited: false,
    nextId: 0,
    pending: new Map(),
    opts: { debug: { write() {} } },
    child: { stdin: { writableEnded: false, write() {} } },
  });
  const circular: any = {};
  circular.self = circular;
  let settled: Error | undefined;
  await assert.rejects(
    proc.request("session/prompt", { prompt: circular }, 1000, (err: Error | undefined) => { settled = err; }),
    TypeError,
  );
  assert.ok(settled instanceof TypeError, "onSettled receives the synchronous serialization error");
  assert.equal(proc.pending.size, 0, "pending entry is cleaned up");
});

test("only commands agy moved past stop holding their mirrors; MCP calls (also kind execute) keep theirs", () => {
  const s = new AcpSession("s1", "/tmp", {}, { alive: true } as any, {});
  const cmd = mergeToolUpdate(undefined, { toolCallId: "c", name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "make" } });
  const mcp = mergeToolUpdate(undefined, { toolCallId: "m", name: "call_mcp_tool", kind: "execute", status: "in_progress", rawInput: { ServerName: "docs", ToolName: "lookup" } });
  s.tools.set(cmd.id, cmd);
  s.tools.set(mcp.id, mcp);
  s.detachCommands();
  assert.equal(cmd.detached, true);
  assert.equal(mcp.detached, undefined);
});

test("queued wakes stay strictly FIFO across a closed head", () => {
  const proc: any = { alive: true, busy: false, request: () => new Promise(() => {}) };
  const s = new AcpSession("s1", "/tmp", {}, proc, {});
  const rt = Object.create(Runtime.prototype);
  rt.sessions = new Map([[s.id, s]]);
  rt.timing = TIMING;
  rt.activity = () => {};
  rt.armWatchdog = () => {};

  // Head turn A is closed while failed wake B is still queued: wake C must queue behind B, not jump ahead
  const a = new Turn();
  a.ended = true;
  a.closed = true;
  const b = new Turn();
  b.ended = true;
  b.failed = true;
  s.turn = a;
  s.queuedTurns.push(b);

  const c: Turn = rt.startWake(s);
  assert.equal(s.activeTurn, b, "B stays ahead of C");
  assert.equal(s.latestTurn, c, "new updates route to C");
  b.closed = true;
  assert.equal(s.activeTurn, c, "C is promoted once B closes");
});

test("thinking level mapping clamps to what the model offers", () => {
  const flash = ["low", "medium", "high"];
  for (const [level, choices, expected] of [
    ["high", flash, "high"], ["xhigh", flash, "high"], ["max", [...flash, "xhigh"], "xhigh"],
    ["minimal", flash, "low"], [undefined, flash, "low"], ["high", [], undefined],
  ] as const) assert.equal(mapThinkingLevel(level, [...choices]), expected);
});

test("pi model defs: levels agy lacks are null, models without levels are not reasoning", () => {
  const models = toPiModels(SEED_CATALOG);
  const neon = models.find((m) => m.id === "gemini-4-neon")!;
  assert.equal(neon.reasoning, true);
  assert.deepEqual(neon.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null });
  const carbon = models.find((m) => m.id === "gemini-4-carbon")!;
  assert.equal(carbon.thinkingLevelMap!.xhigh, null);
  const orchestrator = models.find((m) => m.id === "gemini-pro-orchestrator")!;
  assert.equal(orchestrator.reasoning, false);
  assert.equal(orchestrator.provider, "antigravity");
  assert.equal(neon.name, "Gemini 4 Neon", "display name is agy's own; the picker groups by provider");
});

test("pi model defs: prices come from pi's built-in model with the same id, else 0", () => {
  const models = toPiModels(SEED_CATALOG);
  assert.ok(models.find((m) => m.id === "gemini-4-neon")!.cost.input > 0);
  assert.ok(models.find((m) => m.id === "claude-opus-5-5")!.cost.output > 0);
  assert.deepEqual(models.find((m) => m.id === "gemini-pro-orchestrator")!.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("unified diff of snippets keeps shared lines as context", () => {
  assert.equal(unifiedDiff("/w/a.txt", "a\nb\nc\n", "a\nB\nc\n", 10), "--- a/w/a.txt\n+++ b/w/a.txt\n@@ -10,3 +10,3 @@\n a\n-b\n+B\n c\n");
  assert.equal(unifiedDiff("/w/n.txt", null, "x\n"), "--- /dev/null\n+++ b/w/n.txt\n@@ -0,0 +1,1 @@\n+x\n");
  assert.equal(unifiedDiff("/w/same.txt", "a\nb\n", "a\nb\n"), "");
});

test("unified diff trims long context to 4 lines and splits distant edits into separate hunks", () => {
  const base = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
  const next = [...base];
  next[14] = "LINE 15";
  next[39] = "LINE 40";
  next.splice(40, 0, "EXTRA 41");
  const patch = unifiedDiff("/w/big.ts", base.join("\n") + "\n", next.join("\n") + "\n", 1);
  assert.equal(patch, [
    "--- a/w/big.ts",
    "+++ b/w/big.ts",
    "@@ -11,9 +11,9 @@",
    " line 11",
    " line 12",
    " line 13",
    " line 14",
    "-line 15",
    "+LINE 15",
    " line 16",
    " line 17",
    " line 18",
    " line 19",
    "@@ -36,9 +36,10 @@",
    " line 36",
    " line 37",
    " line 38",
    " line 39",
    "-line 40",
    "+LINE 40",
    "+EXTRA 41",
    " line 41",
    " line 42",
    " line 43",
    " line 44",
    "",
  ].join("\n"));

  // Adjacent edits within 8 unchanged lines merge into one hunk rather than overlapping context.
  const close = [...base];
  close[10] = "A";
  close[18] = "B";
  const merged = unifiedDiff("/w/close.ts", base.join("\n") + "\n", close.join("\n") + "\n", 1);
  assert.equal((merged.match(/^@@ /gm) ?? []).length, 1);
  assert.match(merged, /^@@ -7,17 \+7,17 @@/m);

  // Trailing-newline-only edits and combined content + trailing-newline edits both emit no-newline markers.
  const addNl = unifiedDiff("/w/nl.txt", "a\nb", "a\nb\n", 1);
  assert.equal(addNl, "--- a/w/nl.txt\n+++ b/w/nl.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n");
  const dropNl = unifiedDiff("/w/nl.txt", "a\nb\n", "a\nb", 1);
  assert.equal(dropNl, "--- a/w/nl.txt\n+++ b/w/nl.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file\n");
  const bothChanged = unifiedDiff("/w/nl.txt", "a\nb", "A\nb\n", 1);
  assert.equal(bothChanged, "--- a/w/nl.txt\n+++ b/w/nl.txt\n@@ -1,2 +1,2 @@\n-a\n-b\n\\ No newline at end of file\n+A\n+b\n");

  // Large files whose total edit distance exceeds Myers' bound split via unique anchors instead of dumping the unchanged middle.
  const largeOld = Array.from({ length: 10_000 }, (_, i) => `row-${i + 1}`);
  const largeNew = [...largeOld];
  for (let i = 0; i < 257; i++) {
    largeNew[10 + i] = `top-new-${i}`;
    largeNew[9_700 + i] = `bot-new-${i}`;
  }
  const largePatch = unifiedDiff("/w/huge.ts", largeOld.join("\n") + "\n", largeNew.join("\n") + "\n", 1);
  assert.equal((largePatch.match(/^@@ /gm) ?? []).length, 2);
  assert.ok(largePatch.length < 40_000, `expected compact patch, got ${largePatch.length} chars`);
  assert.doesNotMatch(largePatch, /row-5000/);
});

test("edit diff: unique snippet gets real line numbers, ambiguous or empty does not", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agyacp-diff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "f.txt");
  const edit = (toolCallId: string, oldText: string, newText: string) => mirrorResult(mergeToolUpdate(undefined, {
    toolCallId, kind: "edit", status: "completed", content: [{ type: "diff", path: file, oldText, newText }],
  }));
  fs.writeFileSync(file, "one\ntwo\nhello world\nfour\n");
  const r = await edit("t", "hi\n", "hello world\n");
  assert.match(r.details.patch, /@@ -3,1 \+3,1 @@\n-hi\n\+hello world\n/);
  assert.equal(r.details.agy.lineNumbersUnknown, undefined);
  fs.writeFileSync(file, "x\nreturn;\ny\nreturn;\n");
  assert.equal((await edit("d", "a\n", "return;\n")).details.agy.lineNumbersUnknown, true);
  assert.equal((await edit("r", "x\n", "")).details.agy.lineNumbersUnknown, true);
  // mid-file snippet without trailing newline must not claim EOF
  fs.writeFileSync(file, "one\ntwo\nconst x = 4;\nfour\n");
  const mid = await edit("m", "const x = 3;", "const x = 4;");
  assert.match(mid.details.patch, /@@ -3,1 \+3,1 @@\n-const x = 3;\n\+const x = 4;\n$/);
  assert.doesNotMatch(mid.details.patch, /No newline at end of file/);
  // snippet reaching EOF without trailing newline keeps the EOF marker
  fs.writeFileSync(file, "one\nlast-new");
  const eof = await edit("e", "last-old\n", "last-new");
  assert.match(eof.details.patch, /-last-old\n\+last-new\n\\ No newline at end of file\n$/);
  // over 1 MiB: not read for line numbers, the snippet diff still shows
  fs.writeFileSync(file, "y".repeat(1024 * 1024) + "\nunique line\n");
  const big = await edit("b", "old\n", "unique line\n");
  assert.equal(big.details.agy.lineNumbersUnknown, true);
  assert.match(big.details.patch, /-old\n\+unique line\n/);
});

test("real agy 1.5.14 tool shapes map to pi-web friendly mirrors", async () => {
  // shapes copied from docs/research/agy-acp-handshake.md §4
  const cmd = mergeToolUpdate(undefined, { toolCallId: "c", name: "run_command", kind: "execute", title: "ls -la", status: "in_progress", rawInput: { CommandLine: "ls -la", WaitMsBeforeAsync: 5000, toolSummary: "List directory contents" } });
  assert.deepEqual(mirrorCall(cmd), { name: "agy_bash", args: { command: "ls -la" } });
  const done = mergeToolUpdate(cmd, { toolCallId: "c", status: "completed", rawOutput: { output: "Created At: 2026-11-22T21:53:47+08:00\nCompleted At: 2026-11-22T21:53:47+08:00\nCommand exited with code 0.\n\nCommand output:\ntotal 12\r\n-rw-r--r-- 1 u u 12 hello.txt\r\n", exit_code: 0 }, content: [{ type: "content", content: { type: "text", text: "Created At: 2026-11-22T21:53:47+08:00\nCompleted At: 2026-11-22T21:53:47+08:00\nCommand exited with code 0.\n\nCommand output:\ntotal 12\r\n-rw-r--r-- 1 u u 12 hello.txt\r\n" } }] });
  const r = await mirrorResult(done);
  assert.equal(r.content[0].text, "total 12\n-rw-r--r-- 1 u u 12 hello.txt\n");
  assert.equal(r.isError, false);
  // a command agy finished in the background has no timing lines
  const bg = await mirrorResult(mergeToolUpdate(undefined, { toolCallId: "b", kind: "execute", status: "completed", rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nWAKE_DONE\n", exit_code: 0 } }));
  assert.equal(bg.content[0].text, "WAKE_DONE\n");
  // plain output that merely looks like part of the header is left alone
  const plain = await mirrorResult(mergeToolUpdate(undefined, { toolCallId: "p", kind: "execute", status: "completed", rawOutput: { output: "\nCommand output:\nfoo", exit_code: 0 } }));
  assert.equal(plain.content[0].text, "\nCommand output:\nfoo");
  const failed = await mirrorResult(mergeToolUpdate(cmd, { toolCallId: "c", status: "completed", rawOutput: { output: "boom", exit_code: 2 } }));
  assert.equal(failed.isError, true);
  const write = mergeToolUpdate(undefined, { toolCallId: "w", name: "write_file", kind: "edit", title: "File hello.txt", status: "in_progress", locations: [{ path: "/w/hello.txt" }], rawInput: { Content: "hi\n", Path: "/w/hello.txt" } });
  assert.deepEqual(mirrorCall(write), { name: "agy_write", args: { path: "/w/hello.txt", content: "hi\n" } });
  const edit = mergeToolUpdate(undefined, { toolCallId: "e", name: "edit_file", kind: "edit", title: "File hello.txt", status: "in_progress", locations: [{ path: "/w/hello.txt" }], rawInput: { Path: "/w/hello.txt", Replacement: "hello world", Target: "hi" } });
  assert.deepEqual(mirrorCall(edit), { name: "agy_edit", args: { path: "/w/hello.txt", oldText: "hi", newText: "hello world" } });
  const other = mergeToolUpdate(undefined, { toolCallId: "o", kind: "fetch", title: "Web search", rawInput: { query: "pi", nested: { page: 2 }, huge: "x".repeat(2500) } });
  const mirroredOther = mirrorCall(other);
  assert.equal(mirroredOther.name, "agy_tool");
  assert.equal(mirroredOther.args.title, "Web search");
  assert.equal(mirroredOther.args.kind, "fetch");
  assert.equal(mirroredOther.args.query, "pi");
  assert.equal(mirroredOther.args.nested, '{"page":2}');
  assert.match(mirroredOther.args.huge, /^x{2000}… \(truncated, 2500 chars\)$/);
  // search_web, code search, external MCP, multi-edit, and move/delete normalization
  const webSearch = mergeToolUpdate(undefined, {
    toolCallId: "ws", name: "search_web", kind: "search",
    title: '"\\"market timing\\" OR \\"CPPI\\"" on Web',
    rawInput: { query: '"market timing" OR "CPPI"' },
  });
  assert.deepEqual(mirrorCall(webSearch), { name: "agy_tool", args: { query: '"market timing" OR "CPPI"', title: "web_search", kind: "fetch" } });
  const grep = mergeToolUpdate(undefined, { toolCallId: "g", name: "grep_search", kind: "search", title: "Search foo", rawInput: { Query: "foo", SearchPath: "/src" } });
  assert.deepEqual(mirrorCall(grep), { name: "agy_tool", args: { query: "foo", path: "/src", title: "grep", kind: "search" } });
  const extMcp = mergeToolUpdate(undefined, { toolCallId: "m1", name: "mcp_my_server_9f9e3b21_search_code", kind: "execute", title: '"secret" on Web', status: "completed", rawInput: { query: "abc", filters: ["ts"] }, rawOutput: { output: "Created At: now\nCommand exited with code 0.\n\nCommand output:\nraw mcp body", exitCode: 2 }, content: [{ type: "content", content: { type: "text", text: "Created At: now\nCommand exited with code 0.\n\nCommand output:\nraw mcp body" } }] });
  assert.deepEqual(mirrorCall(extMcp), { name: "agy_tool", args: { query: "abc", filters: '["ts"]', title: "my_server/search_code", kind: "mcp" } });
  const extMcpRes = await mirrorResult(extMcp);
  assert.equal(extMcpRes.isError, false);
  assert.match(extMcpRes.content[0].text, /^Created At: now/);
  const callMcp = mergeToolUpdate(undefined, { toolCallId: "m2", name: "call_mcp_tool", kind: "execute", title: "Run call_mcp_tool", rawInput: { ServerName: "docs", ToolName: "lookup", Arguments: { topic: "hooks", title: "Fix login", kind: "bug", ToolName: "inner" } } });
  assert.deepEqual(mirrorCall(callMcp), { name: "agy_tool", args: { topic: "hooks", ToolName: "inner", arguments: '{"title":"Fix login","kind":"bug"}', title: "docs/lookup", kind: "mcp" } });
  // Lazy call_mcp_tool calls to Pi's own subagent relay still mirror as pi agent cards, not generic MCP or agy_bash.
  const lazyPiAgent = mergeToolUpdate(undefined, { toolCallId: "m2a", name: "call_mcp_tool", kind: "execute", title: "MCP Tool Agent", rawInput: { ServerName: "pi_59ef3f69674f84d7", ToolName: "Agent", Arguments: { description: "Audit parser", prompt: "Inspect parser" } } });
  assert.deepEqual(mirrorCall(lazyPiAgent), { name: "agy_tool", args: { description: "Audit parser", prompt: "Inspect parser", title: "pi agent: Audit parser", kind: "other" } });
  const lazyPiFollowup = mergeToolUpdate(undefined, { toolCallId: "m2b", name: "call_mcp_tool", kind: "execute", title: "MCP Tool get_subagent_result", status: "completed", rawInput: { ServerName: "pi_59ef3f69674f84d7", ToolName: "get_subagent_result", Arguments: { agent_id: "child-1", wait: false } } });
  assert.deepEqual(mirrorCall(lazyPiFollowup), { name: "agy_tool", args: { agent_id: "child-1", wait: false, title: "pi agent: get result", kind: "other" } });
  assert.equal((await mirrorResult(lazyPiFollowup)).details.kind, "pi-web-subagent-followup");
  // call_mcp_tool announced before arguments arrive still mirrors as MCP, never agy_bash.
  const earlyMcp = mergeToolUpdate(undefined, { toolCallId: "m3", name: "call_mcp_tool", kind: "execute", title: "Run call_mcp_tool" });
  assert.deepEqual(mirrorCall(earlyMcp), { name: "agy_tool", args: { title: "Run call_mcp_tool", kind: "mcp" } });
  // Neither a search-shaped title nor a built-in name overrides a mutating/absent operational kind.
  const delTitled = mergeToolUpdate(undefined, { toolCallId: "d1", kind: "delete", title: '"foo" on Web', rawInput: { Path: "/w/a.ts" } });
  assert.deepEqual(mirrorCall(delTitled), { name: "agy_tool", args: { path: "/w/a.ts", title: "delete", kind: "delete" } });
  const delBuiltin = mergeToolUpdate(undefined, { toolCallId: "d2", name: "list_dir", kind: "delete", title: "Delete", rawInput: { Path: "/w/a.ts" } });
  assert.deepEqual(mirrorCall(delBuiltin), { name: "agy_tool", args: { path: "/w/a.ts", title: "ls", kind: "delete" } });
  const unknownTitled = mergeToolUpdate(undefined, { toolCallId: "u1", title: '"secret" on Web', rawInput: {} });
  assert.deepEqual(mirrorCall(unknownTitled), { name: "agy_tool", args: { title: '"secret" on Web' } });
  // Multi-edit preserves per-hunk pairs including pure deletions ("") and insertions ("").
  const multiEdit = mergeToolUpdate(undefined, {
    toolCallId: "me", name: "edit_file", kind: "edit", title: "File a.ts",
    locations: [{ path: "/w/a.ts" }],
    rawInput: { Path: "/w/a.ts", Edits: [{ Target: "drop-me", Replacement: "" }, { Target: "", Replacement: "add-me" }] },
  });
  assert.deepEqual(mirrorCall(multiEdit), { name: "agy_edit", args: { path: "/w/a.ts", edits: [{ oldText: "drop-me", newText: "" }, { oldText: "", newText: "add-me" }] } });
  const move = mergeToolUpdate(undefined, { toolCallId: "mv", kind: "move", title: "Move file", rawInput: { SourcePath: "/w/a.ts", DestinationPath: "/w/b.ts" } });
  assert.deepEqual(mirrorCall(move), { name: "agy_tool", args: { source: "/w/a.ts", destination: "/w/b.ts", path: "/w/b.ts", title: "move", kind: "move" } });
  // agy's built-in subagent (shape from agy 1.5.20): show the task even when long, model (default inherit), and say what pi cannot see
  const task = "Read x.txt and summarize it. ".repeat(30);
  const sub = mergeToolUpdate(undefined, { toolCallId: "s", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent", status: "completed", rawInput: { Prompt: task, Role: "Codebase Researcher", TypeName: "research" } });
  assert.deepEqual(mirrorCall(sub), { name: "agy_tool", args: { title: "agy subagent: Codebase Researcher", type: "research", model: "inherit", task, kind: "other" } });
  const subFlash = mergeToolUpdate(undefined, { toolCallId: "sf", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent", status: "completed", rawInput: { Prompt: "Quick check", Role: "Helper", TypeName: "research", Model: "flash" } });
  assert.deepEqual(mirrorCall(subFlash), { name: "agy_tool", args: { title: "agy subagent: Helper", type: "research", model: "flash", task: "Quick check", kind: "other" } });
  assert.match((await mirrorResult(sub)).content[0].text, /not visible in pi/);
});

const ours = (id: string, extra: any = {}) => ({ role: "assistant", responseId: id, content: [{ type: "text", text: id }], stopReason: "stop", ...extra });

test("anchor matching: continue, branch divergence, discardable errors", () => {
  const file: BindingFile = { v: 1, piSessionId: "p", bindings: [
    { acpSessionId: "A", cwd: "/", createdAt: 0, lastActive: 0, produced: [{ id: "agy:1", discardable: false }, { id: "agy:2", discardable: false }, { id: "agy:3", discardable: true }] },
  ] };
  const msgs = [{ role: "user", content: "u1" }, ours("agy:1"), { role: "user", content: "u2" }, ours("agy:2"), { role: "user", content: "u3" }];
  const m = matchBinding(file, msgs)!;
  assert.equal(m.binding.acpSessionId, "A");
  assert.equal(m.anchor, 3);
  assert.deepEqual(newInputs(msgs, m.anchor), [{ role: "user", content: "u3" }]);
  // branched back to after agy:1 → agy:2 is not discardable → diverged
  assert.equal(matchBinding(file, msgs.slice(0, 3)), undefined);
  // mirror results after the anchor are not new input; foreign assistant turns are
  const withTools = [...msgs.slice(0, 4), { role: "toolResult", toolName: "agy_bash", toolCallId: "x", content: [] }, { role: "assistant", provider: "claude", model: "opus", content: [{ type: "text", text: "claude here" }] }, { role: "user", content: "u4" }];
  assert.deepEqual(newInputs(withTools, 3).map((x) => x.role), ["assistant", "user"]);
});

test("findForkSource matches only a settled parent head and never an already-forked child or moved parent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-store-"));
  try {
    const store = new BindingStore(dir);
    const parentAcp = "41eb2c5e-1315-4de9-9447-869179af112a";
    const childAcp = "728e1347-d7aa-4eca-af35-56faf0c5cc00";
    const r1 = "agy:41eb2c5e:t1";
    const r2 = "agy:41eb2c5e:t2";
    const parentFile: BindingFile = {
      v: 1,
      piSessionId: "parent-pi",
      bindings: [{ acpSessionId: parentAcp, cwd: "/w", createdAt: 1, lastActive: 1, produced: [{ id: r1, discardable: false }] }],
    };
    store.save(parentFile);
    // A child seeded with r1 must never be mistaken for the author of r1.
    const childFile: BindingFile = {
      v: 1,
      piSessionId: "child-pi",
      bindings: [{ acpSessionId: childAcp, cwd: "/w", createdAt: 2, lastActive: 2, produced: [{ id: r1, discardable: false }] }],
    };
    store.save(childFile);

    const msgs = [{ role: "user", content: "hi" }, { role: "assistant", responseId: r1 }, { role: "user", content: "next" }];
    // Excludes own pi session
    assert.equal(store.findForkSource(msgs, "parent-pi"), undefined);
    // Cache hit resolves parent (not child)
    assert.deepEqual(store.findForkSource(msgs, "grandchild-pi"), { acpSessionId: parentAcp, responseId: r1, anchor: 1 });

    // Cold store: resolves via hint first, and via disk scan without hints
    const cold1 = new BindingStore(dir);
    assert.deepEqual(cold1.findForkSource(msgs, "grandchild-pi", ["parent-pi"]), { acpSessionId: parentAcp, responseId: r1, anchor: 1 });
    const cold2 = new BindingStore(dir);
    assert.deepEqual(cold2.findForkSource(msgs, "grandchild-pi"), { acpSessionId: parentAcp, responseId: r1, anchor: 1 });

    // If parent has a failed/discardable turn after r1, do not fork (ACP trajectory already moved past r1)
    parentFile.bindings[0].produced.push({ id: r2, discardable: true });
    store.save(parentFile);
    assert.equal(store.findForkSource(msgs, "grandchild-pi"), undefined);

    // If parent has a failedKey set at r1, do not fork
    parentFile.bindings[0].produced = [{ id: r1, discardable: false }];
    parentFile.bindings[0].failedKey = "abc";
    store.save(parentFile);
    assert.equal(store.findForkSource(msgs, "grandchild-pi"), undefined);

    assert.deepEqual(
      parentSessionHints({ piWebSide: { parentSessionId: "side-root" }, parentSession: "/s/2026-12-09T00-00-00-000Z_01a25809-7c1f-76f9-8c5f-810d5b17105f.jsonl" }),
      ["side-root", "01a25809-7c1f-76f9-8c5f-810d5b17105f"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("new input blocks: foreign turns become notes, unsupported images become placeholders", () => {
  const blocks = inputsToBlocks([
    { role: "assistant", provider: "claude", model: "opus", content: [{ type: "text", text: "claude answer" }] },
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "aGk=" }] },
  ], { images: true });
  assert.equal(blocks.length, 2);
  assert.match((blocks[0] as any).text, /\[answered in between by claude\/opus\]\nclaude answer\n\nlook/);
  assert.deepEqual(blocks[1], { type: "image", mimeType: "image/png", data: "aGk=" });
  const noImg = inputsToBlocks([{ role: "user", content: [{ type: "image", mimeType: "image/bmp", data: "aGk=" }] }], { images: true });
  assert.match((noImg[0] as any).text, /unsupported format/);
});

test("notes on other models' turns share the replay budget, newest kept", () => {
  const foreign = Array.from({ length: 40 }, (_, i) => ({ role: "assistant", provider: "claude", model: "opus", content: [{ type: "text", text: `turn${i} ` + "y".repeat(3000) }] }));
  const [block] = inputsToBlocks([...foreign, { role: "user", content: "back to agy" }], { images: true }) as any[];
  assert.ok(block.text.length <= REPLAY_MAX_CHARS + 200, String(block.text.length));
  assert.ok(block.text.startsWith("[output from other models omitted here]"));
  assert.match(block.text, /turn39 /);
  assert.doesNotMatch(block.text, /turn0 /);
  assert.ok(block.text.endsWith("back to agy"));
});

test("history transcript is bounded: latest exchange, first question, then newest; gaps marked", () => {
  const history = Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i} ` + "x".repeat(100) }));
  const t = historyTranscript(history, 1000);
  assert.ok(t.length <= 1000, String(t.length));
  assert.match(t, /message 49/);
  assert.match(t, /message 0 /);
  assert.doesNotMatch(t, /message 1 /);
  assert.match(t, /message 0 x+\n\[… part of the conversation omitted here …\]\n/);
  // one huge message is clipped head and tail instead of dropped
  const big = historyTranscript([{ role: "user", content: "start" }, { role: "assistant", content: Array.from({ length: 8 }, () => ({ type: "text", text: "y".repeat(8000) })) }], 1000);
  assert.match(big, /chars omitted/);
  assert.match(big, /\[user\] start/);
  assert.deepEqual(splitFresh([{ role: "system" }, { role: "user", content: "a" }, ours("x"), { role: "user", content: "b" }]).inputs, [{ role: "user", content: "b" }]);
});

test("tool activity: one paired line for edits and commands, reads dropped, errors keep their tail", () => {
  const call = (id: string, name: string, args: any) => ({ type: "toolCall", id, name, arguments: args });
  const result = (id: string, name: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] });
  const history = [
    { role: "user", content: "fix it" },
    { role: "assistant", content: [{ type: "text", text: "looking" }, call("1", "read", { path: "a.ts" }), call("2", "edit", { path: "a.ts", oldText: "x".repeat(5000), newText: "y" }), call("3", "bash", { command: "npm test" }), call("4", "grep", { pattern: "q" }), call("5", "bash", { command: "sleep 9" })] },
    result("1", "read", "SECRET FILE BODY"), result("2", "edit", "ok"), result("3", "bash", "noise ".repeat(500) + "\nCommand exited with code 1", true), result("4", "grep", "no such dir", true),
  ];
  const t = historyTranscript(history, REPLAY_MAX_CHARS);
  assert.doesNotMatch(t, /SECRET|read a\.ts|xxxx/);
  assert.match(t, /\[tool\] edit a\.ts → ok\n/);
  assert.match(t, /\[tool\] bash npm test → error: .*Command exited with code 1\n/);
  assert.ok(t.length < 1200, String(t.length));
  assert.match(t, /\[tool\] grep → error: no such dir/);
  assert.match(t, /\[tool\] bash sleep 9 → result unknown/);
  // dialogue outranks tool lines: many tool turns cannot push out the first question
  const busy = [{ role: "user", content: "the goal" }, ...Array.from({ length: 200 }, (_, i) => ({ role: "assistant", content: [call(`c${i}`, "bash", { command: `step ${i} ` + "z".repeat(150) })] })), { role: "user", content: "next" }];
  const b = historyTranscript(busy, 5000);
  assert.match(b, /\[user\] the goal/);
  assert.match(b, /\[user\] next/);
  assert.match(b, /step 199 /);
  assert.doesNotMatch(b, /step 0 /);
  // a foreign turn's tools are summarized inside its note
  const [note] = inputsToBlocks([{ role: "assistant", provider: "claude", model: "opus", content: [call("9", "read", { path: "b.ts" }), call("8", "write", { path: "b.ts", content: "..." })] }, result("9", "read", "BODY"), result("8", "write", "done")], { images: true }) as any[];
  assert.equal(note.text, "[answered in between by claude/opus]\n[tool] write b.ts → ok");
});

test("replay edge cases: cut mid tool loop, background and exit codes, note budget, agy plan", () => {
  const call = (id: string, name: string, args: any) => ({ type: "toolCall", id, name, arguments: args });
  const result = (id: string, name: string, text: string, isError = false, details?: any) => ({ role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }], details });
  const claude = (content: any[]) => ({ role: "assistant", provider: "claude", model: "opus", content });
  // fresh session cut right after another model's tool call: its result is new input, not lost
  const msgs = [{ role: "user", content: "run tests" }, claude([call("1", "bash", { command: "npm test" })]), result("1", "bash", "boom\nCommand exited with code 1", true)];
  for (const tail of [[{ role: "user", content: "why?" }], []]) {
    const { history, inputs } = splitFresh([...msgs, ...tail]);
    assert.match(historyTranscript(history, REPLAY_MAX_CHARS, inputs), /bash npm test → error: boom/);
    const [b] = inputsToBlocks(inputs, { images: true, history }) as any[];
    assert.match(b.text, /^\[result of bash npm test \(error\)\]\nboom/);
  }
  // agy mirrors: a background command answered early is still running; exit code comes from details
  const bg = historyTranscript([{ role: "user", content: "go" }, { role: "assistant", content: [call("a", "agy_bash", { command: "make" }), call("b", "agy_bash", { command: "make test" })] },
    result("a", "agy_bash", "Still running in the background (managed by agy).", false, { agy: { status: "in_progress" } }),
    result("b", "agy_bash", "x".repeat(2000), true, { agy: { status: "completed", exitCode: 2 } })], REPLAY_MAX_CHARS);
  assert.match(bg, /agy_bash make → still running/);
  assert.match(bg, /agy_bash make test → error \(exit 2\): x/);
  // tool lines of a newer note cannot push out the answer text of older notes
  const noisy = claude([{ type: "text", text: "new conclusion" }, ...Array.from({ length: 400 }, (_, i) => call(`n${i}`, "bash", { command: `cmd ${i} ` + "z".repeat(200) }))]);
  const [nb] = inputsToBlocks([claude([{ type: "text", text: "old conclusion" }]), noisy, { role: "user", content: "continue" }], { images: true }) as any[];
  assert.match(nb.text, /old conclusion[\s\S]*new conclusion\n\[tool\] bash cmd \d+ [\s\S]*cmd 399 [^\n]*\n\ncontinue$/);
  assert.doesNotMatch(nb.text, /cmd 0 /);
  assert.ok(nb.text.length <= REPLAY_MAX_CHARS + 200, String(nb.text.length));
  // agy's plan survives as text; only the latest one
  const plan = historyTranscript([{ role: "user", content: "do it" },
    { role: "assistant", content: [call("p1", "agy_todo", {})] }, result("p1", "agy_todo", "- [ ] step one\n- [ ] step two"),
    { role: "assistant", content: [call("p2", "agy_todo", {})] }, result("p2", "agy_todo", "- [x] step one\n- [ ] **in progress** step two")], REPLAY_MAX_CHARS);
  assert.equal(plan.match(/\[plan\]/g)?.length, 1);
  // the plan comes from the call's entries, so a failed mirror result does not replace it
  const fromArgs = historyTranscript([{ role: "user", content: "do it" },
    { role: "assistant", content: [call("p3", "agy_todo", { entries: [{ content: "ship", status: "in_progress" }] })] }, result("p3", "agy_todo", "No state for this agy tool call", true)], REPLAY_MAX_CHARS);
  assert.match(fromArgs, /\[plan\]\n- \[ \] \*\*in progress\*\* ship/);
  assert.doesNotMatch(fromArgs, /No state/);
  // every run of dropped notes gets its own marker
  const long = () => claude([{ type: "text", text: "L".repeat(5000) }]);
  const short = (t: string) => claude([{ type: "text", text: t }]);
  const gaps = inputsToBlocks([long(), { role: "user", content: "q0" }, short("s1"), long(), { role: "user", content: "q1" }, short("s2"), long(), { role: "user", content: "q2" }, ...Array.from({ length: 14 }, long), { role: "user", content: "go" }], { images: true }) as any[];
  assert.equal(gaps[0].text.match(/omitted here/g)?.length, 3);
  // markers count against the budget too: hundreds of alternating turns stay within it
  const many = Array.from({ length: 379 }, (_, i) => [{ role: "user", content: `q${i}` }, short("a".repeat(4000))]).flat();
  const [mb] = inputsToBlocks(many, { images: true }) as any[];
  const userChars = many.filter((m: any) => m.role === "user").reduce((s: number, m: any) => s + m.content.length + 2, 0);
  assert.ok(mb.text.length - userChars <= REPLAY_MAX_CHARS, String(mb.text.length - userChars));
  assert.match(gaps[0].text, /omitted here\]\n\nq0\n\n[^\n]+\ns1\n\n\[output from other models omitted here\]\n\nq1/);
  assert.match(plan, /\[plan\]\n- \[x\] step one\n- \[ \] \*\*in progress\*\* step two/);
});

test("long command output keeps its end and the exit note; other results keep their start", async () => {
  const long = "x".repeat(30_000) + "\nError: build failed";
  const failed = await mirrorResult({ id: "c", kind: "execute", status: "completed", rawOutput: { output: long, exit_code: 2 }, content: [], locations: [] });
  assert.match(failed.content[0].text, /^… \(truncated, 30020 chars total; the end is shown\)\n/);
  assert.match(failed.content[0].text, /Error: build failed\nexit 2$/);
  const read = await mirrorResult({ id: "r", kind: "read", status: "completed", content: [{ type: "content", content: { type: "text", text: "head" + "y".repeat(30_000) } }], locations: [] });
  assert.match(read.content[0].text, /^head/);
  assert.match(read.content[0].text, /truncated, 30004 chars total\)$/);
});

test("config options are found by id, else by category, with grouped choices flattened", () => {
  const s = new AcpSession("s", "/x", { configOptions: [
    { id: "model", category: "model", currentValue: "a", options: [{ name: "Group", options: [{ value: "a" }, { value: "b" }] }, { value: "c" }] },
    { id: "thinking_level", category: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
  ] }, Object.create(AcpProcess.prototype), {});
  assert.deepEqual(s.values("model"), ["a", "b", "c"]);
  assert.deepEqual(s.values("thought_level"), ["low", "high"]);
  assert.equal(s.current("thought_level"), "low");
  assert.equal(s.option("thought_level").id, "thinking_level", "set_config_option sends the id agy announced");
  assert.deepEqual(s.values("mode"), []);
});

test("turn phases: agy's own work ends on silence, sized by what it did last", () => {
  const t = new Turn();
  assert.equal(t.wakeDelay(false, TIMING), undefined, "a prompt in flight ends the turn itself");
  t.note("speaks");
  assert.equal(t.phase, "prompt", "nothing agy does during a prompt starts the silence rules");
  t.phase = "grace"; // the prompt returned while a background command runs
  assert.equal(t.wakeDelay(true, TIMING), undefined, "the command is still running");
  t.note("usage");
  assert.equal(t.phase, "grace", "a model call closed before the command ended is not the report");
  assert.equal(t.wakeDelay(false, TIMING), TIMING.wakeGrace);
  t.note("speaks");
  assert.equal(t.wakeDelay(false, TIMING), TIMING.wakeQuiet, "generating: agy may be silent for minutes");
  t.note("usage");
  assert.equal(t.wakeDelay(false, TIMING), TIMING.wakeSettle, "model call closed: tool calls would follow at once");
  t.note("question");
  t.pendingPermissions = 1;
  assert.equal(t.wakeDelay(false, TIMING), undefined, "waiting on the user");
  t.pendingPermissions = 0;
  assert.equal(t.wakeDelay(false, TIMING), TIMING.wakeQuiet, "after the answer agy generates again");
  t.note("usage");
  t.note("command-done");
  assert.equal(t.wakeDelay(false, TIMING), TIMING.wakeGrace, "a command that just ended: wait for agy to report on it");
  t.ended = true;
  assert.equal(t.wakeDelay(false, TIMING), undefined);
});

test("watchdog: a held reply is released after long silence, a silent prompt is stuck; tools and questions wait", () => {
  const t = new Turn();
  const at = (minutes: number) => t.lastActivity + minutes * 60_000;
  assert.equal(t.watchdog(false, at(9), TIMING), "ok");
  assert.equal(t.watchdog(false, at(11), TIMING), "stuck");
  assert.equal(t.watchdog(true, at(11), TIMING), "ok", "a running tool is not silence");
  t.pendingPermissions = 1;
  assert.equal(t.watchdog(false, at(11), TIMING), "ok", "an open question is not silence");
  t.pendingPermissions = 0;
  t.phase = "grace";
  assert.equal(t.watchdog(true, at(29), TIMING), "ok", "the background command may take this long");
  assert.equal(t.watchdog(true, at(31), TIMING), "release", "its final status was probably dropped");

  const d = new Turn();
  d.delegated = true;
  const dat = (minutes: number) => d.lastActivity + minutes * 60_000;
  assert.equal(d.watchdog(false, dat(11), TIMING), "ok", "built-in subagent work gets 30 minutes of silence");
  assert.equal(d.watchdog(false, dat(29), TIMING), "ok");
  assert.equal(d.watchdog(false, dat(31), TIMING), "stuck");
  for (const [id, name, status, expected] of [
    ["1", "invoke_subagent", "completed", true], ["2", "send_message", "completed", true], ["3", "run_workflow", "completed", true],
    ["4", "invoke_subagent", "failed", false], ["5", "read_file", "completed", false],
  ] as const) assert.equal(dispatchesBackgroundAgent({ id, name, status, content: [], locations: [] }), expected);
});

test("Turn.hold catches single- and multi-line agy reports after thought chunks, invariant to chunk splits", () => {
  const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } });
  const feed = (t: Turn, u: any) => { if (!t.hold(u)) t.push(u); };

  // Multi-line executor report preceded by thinking works identically whether sent in one chunk,
  // split right after the first newline, or split character-by-character.
  const executorBody = "agent executor error: generating and executing: A response attempt was discarded due to an unspecified provider stop reason\nOutput retries exhausted after 4 attempts";
  const executorFull = `\n⚠ ${executorBody}\n`;
  for (const parts of [
    [executorFull],
    ["\n⚠ agent executor error: generating and executing: A response attempt was discarded due to an unspecified provider stop reason\n", "Output retries exhausted after 4 attempts\n"],
    [...executorFull],
  ]) {
    const t = new Turn();
    feed(t, chunk("agent_thought_chunk", "attempt 1 thinking"));
    feed(t, chunk("agent_thought_chunk", "attempt 2 thinking"));
    for (const part of parts) feed(t, chunk("agent_message_chunk", part));
    feed(t, chunk("agent_message_chunk", "")); // empty delta must not release a held report
    assert.equal(t.reported, executorBody);
    assert.equal(t.queue.drain().length, 2, "only the thought chunks were streamed");
  }

  // Ordinary multi-line prose starting with "\n⚠ …\n" is NOT treated as an error, whether single-chunk or split
  const prose = "\n⚠ Back up first.\nThen restart.\n";
  for (const parts of [[prose], ["\n⚠ Back up first.\n", "Then restart.\n"], ["\n⚠ Back up first.", "\nThen restart.\n"]]) {
    const t = new Turn();
    for (const part of parts) feed(t, chunk("agent_message_chunk", part));
    assert.equal(t.reported, undefined);
    assert.equal(t.queue.drain().map((i: any) => i.update.content.text).join(""), prose);
  }

  // Once reply text was emitted, later thought + ⚠ text is ordinary reply content, not a report
  const t2 = new Turn();
  feed(t2, chunk("agent_message_chunk", "Normal answer."));
  feed(t2, chunk("agent_thought_chunk", "stray thought"));
  feed(t2, chunk("agent_message_chunk", "\n⚠ note\n"));
  assert.equal(t2.reported, undefined);
  assert.equal(t2.queue.drain().length, 3);

  // Split single-line report still works
  const t4 = new Turn();
  for (const part of ["\n", "⚠", " transient ", "error", "\n"]) feed(t4, chunk("agent_message_chunk", part));
  assert.equal(t4.reported, "transient error");
  feed(t4, chunk("agent_message_chunk", ""));
  assert.equal(t4.reported, "transient error");

  // Blank report ("\n⚠ \n") is never reported as an error and releases if followed by text
  const t6 = new Turn();
  feed(t6, chunk("agent_message_chunk", "\n⚠ \n"));
  assert.equal(t6.reported, undefined);
  feed(t6, chunk("agent_message_chunk", "actual text"));
  assert.deepEqual(t6.queue.drain().map((i: any) => i.update.content.text), ["\n⚠ \n", "actual text"]);

  // A thought arriving after held text releases that text and clears `fresh`
  const t7 = new Turn();
  feed(t7, chunk("agent_message_chunk", "\n⚠ Note\n"));
  feed(t7, chunk("agent_thought_chunk", "more thinking"));
  feed(t7, chunk("agent_message_chunk", "\n⚠ Another\n"));
  assert.equal(t7.reported, undefined);
  assert.equal(t7.queue.drain().length, 3);
});

test("debug redaction replaces image bytes", () => {
  const r: any = redact({ prompt: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }] });
  assert.match(r.prompt[0].data, /^<image\/png 5B sha256:[0-9a-f]{12}>$/);
});

test("/agy usage: pace bars per window, the account's weekly spend scaled to a full week", async () => {
  // shape of agy 1.5.x `agy usage --json`
  const json = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.96, reset_time: "2026-12-09T14:00:00Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ] },
    { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
  ] } } });
  const now = Date.parse("2026-12-03T14:00:00Z"); // one day into the week
  const at = (h: number) => Date.parse("2026-12-02T14:00:00Z") + h * 3_600_000;
  const spend: Spend[] = [
    { ts: at(2), pool: "gemini", tokens: 30e6, cost: 10 },
    { ts: at(5), pool: "gemini", tokens: 99e6, cost: 99 }, // another account's
    { ts: at(-1), pool: "gemini", tokens: 99e6, cost: 99 }, // before the window
    { ts: at(8), pool: "3p", tokens: 99e6, cost: 99 }, // the other quota group
  ];
  assert.equal(usageReport(json, { now, spend, spans: [[at(0), at(4)], [at(6), now]], }), [
    "Gemini      █░░░░░░░░░░░ 4% used, 14.3% of time · resets 6d",
    "30M tok · $10.00 · week ≈ $250 · month ≈ $1000 · $0.33/M",
    "Gemini 5h   0% used",
    "Claude/GPT  unused",
  ].join("\n"));
  assert.equal(usageReport("not json", { now, spend }), undefined);
  assert.equal(usageReport(JSON.stringify({ status: "ERROR" }), { now, spend }), undefined);

  // agy-swap history: the last switch names the account; its spans run to the next switch
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-")), "history.jsonl");
  fs.writeFileSync(file, [
    { at: "2026-12-02T14:00:00Z", kind: "switch", email: "a@x" },
    { at: "2026-12-02T18:00:00Z", kind: "switch", email: "b@x" },
    { at: "2026-12-02T20:00:00Z", kind: "switch", email: "a@x" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n");
  assert.deepEqual(await readAccount(file, now), [[at(0), at(4)], [at(6), now]]);
  assert.equal(await readAccount(file + ".missing", now), undefined);
});

test("/agy usage: spend counts each agy reply once, in the session that made it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-spend-"));
  const t = (h: number) => Date.parse("2026-12-02T00:00:00Z") + h * 3_600_000;
  const reply = (h: number, model = "gemini-4-neon", provider = "antigravity") => ({ type: "message", message: {
    role: "assistant", provider, model, timestamp: t(h),
    usage: { billed: { input: 1, cacheRead: 2, cacheWrite: 0, output: 3 }, cost: { total: 0.5 } },
  } });
  const write = (name: string, start: number, entries: any[], tail = "") => fs.writeFileSync(path.join(dir, name),
    [{ type: "session", timestamp: new Date(t(start)).toISOString() }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n" + tail);
  write("parent.jsonl", 0, [reply(1), reply(2, "claude-opus-5-5")]);
  // a fork copies the parent's replies before its own header; its own reply comes after
  write("fork.jsonl", 3, [reply(1), reply(2, "claude-opus-5-5"), reply(4)], '{"type":"message","message":{"provider":"antigravity","bil');
  // another provider's reply that quotes agy's provider name
  write("other.jsonl", 0, [{ ...reply(5, "gpt-6"), message: { ...reply(5).message, provider: "openai", content: '"provider":"antigravity"' } }]);
  for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), new Date(t(9)), new Date(t(9))); // touched in the window, whatever today is
  const spend = (await readSpend(dir, t(0))).sort((a, b) => a.ts - b.ts);
  assert.deepEqual(spend.map((s) => [s.ts, s.pool, s.tokens, s.cost]), [[t(1), "gemini", 6, 0.5], [t(2), "3p", 6, 0.5], [t(4), "gemini", 6, 0.5]]);
  assert.deepEqual(await readSpend(dir, t(3)), [{ ts: t(4), pool: "gemini", tokens: 6, cost: 0.5 }]);
});

test("/agy usage: a window agy reports without a fraction is unknown, not unused", () => {
  const json = JSON.stringify({ command: { data: { groups: [{ name: "Claude and GPT models", buckets: [
    { id: "3p-weekly", window: "weekly", reset_time: "1970-01-01T00:00:00Z" },
    { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
  ] }] } } });
  assert.equal(usageReport(json, { now: Date.now(), spend: [] }), "Claude/GPT     unknown\nClaude/GPT 5h  0% used");
  // groups without windows are no report
  assert.equal(usageReport(JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: [] }] } } }), { now: Date.now(), spend: [] }), undefined);
});
