import assert from "node:assert/strict";
import fs, { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { mock } from "node:test";
import { createJiti } from "jiti";
import { makeTempDir } from "./__fixtures__/test-helpers.mjs";

let trackRead;
const createReadStream = fs.createReadStream;
mock.method(fs, "createReadStream", (path, ...args) => {
  trackRead?.(path);
  return createReadStream(path, ...args);
});
syncBuiltinESMExports();
const jiti = createJiti(import.meta.url);
const { searchSessionContents, sessionSearchTerms } = await jiti.import("./session-search.ts");
const { scanSessionFileInfo } = await jiti.import("./session-list-scanner.ts");

function fixture(t, entries, overrides = {}) {
  const dir = makeTempDir(t, "pi-web-search-");
  const path = join(dir, "session.jsonl");
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return { id: "session", path, cwd: dir, created: "2026-01-01", modified: "2026-01-01", firstMessage: "first", messageCount: entries.length, ...overrides };
}

function message(role, content) {
  return { type: "message", message: { role, content } };
}

function trackReads(t) {
  const paths = [];
  trackRead = (path) => paths.push(path);
  t.after(() => { trackRead = undefined; });
  return paths;
}

test("terms AND across messages and display title, with a navigable first body hit", async (t) => {
  const session = fixture(t, [
    { ...message("user", "beta appears first"), id: "beta-entry" },
    message("assistant", "alpha later"),
  ], { name: "Project plan" });
  for (const query of ["alpha beta", "beta\u3000alpha", "alpha beta plan", "alpha alpha beta"]) {
    const result = await searchSessionContents([session], query);
    assert.equal(result.results.length, 1, query);
    assert.equal(result.results[0].entryId, "beta-entry");
    assert.equal(result.results[0].match, "beta");
  }
  for (const query of ["alpha missing", '"alpha beta"', "alpha thinking"]) {
    assert.equal((await searchSessionContents([session], query)).results.length, 0, query);
  }
});

test("quotes preserve exact phrases, embedded quotes and literal operators", async (t) => {
  for (const [query, expected] of [
    ['one "two three" four', ["one", "two three", "four"]], ['one "two three', ["one", "two three"]],
    ['foo"bar [a]+ ""', ['foo"bar', "[a]+"]], ['""', ['""']],
  ]) assert.deepEqual(sessionSearchTerms(query), expected, query);
  const session = fixture(t, [message("user", '中文 phrase with spaces foo"bar [a]+ ""')]);
  for (const query of ['中文 "phrase with spaces"', 'foo"bar [a]+', '""']) {
    assert.equal((await searchSessionContents([session], query)).results.length, 1, query);
  }
  assert.equal((await searchSessionContents([session], '"spaces with"')).results.length, 0);
});

test("finds one literal, case-insensitive snippet per session, newest first", async (t) => {
  const older = fixture(t, [{ ...message("user", "before NEEDLE after"), id: "matched-entry" }, message("user", "needle again")], { id: "older" });
  const newer = fixture(t, [message("assistant", [{ type: "text", text: "another needle" }])], { id: "newer", modified: "2026-02-01" });
  const result = await searchSessionContents([older, newer], " needle ");
  assert.deepEqual(result.results.map(({ session }) => session.id), ["newer", "older"]);
  assert.deepEqual(result.results[1], { session: older, entryId: "matched-entry", blockIndex: 0, before: "before ", match: "NEEDLE", after: " after" });
  assert.equal(result.truncated, false);

  const literal = fixture(t, [message("user", "a".repeat(40) + "!"), message("user", "literal (a+)+$ and [test].*")]);
  assert.equal((await searchSessionContents([literal], "(a+)+$")).results[0].match, "(a+)+$");
  assert.equal((await searchSessionContents([literal], "[test].*")).results[0].match, "[test].*");
});

test("assistant text matches as the chat shows it, without terminal escapes", async (t) => {
  const session = fixture(t, [{ ...message("assistant", [{ type: "text", text: "see \x1b[1mneed\x1b[22mle here" }]), id: "styled" }]);
  const [hit] = (await searchSessionContents([session], "needle")).results;
  assert.deepEqual([hit.entryId, hit.before, hit.match, hit.after], ["styled", "see ", "needle", " here"]);
});

test("title fallback uses the latest catalog name, without a message target", async (t) => {
  const session = fixture(t, [
    { type: "session", id: "session", cwd: "/project", timestamp: "2026-01-01" },
    message("user", "unrelated prompt"),
    { type: "session_info", name: "Old title" },
    { type: "session_info", name: "  Generated 中文 Planning  " },
  ]);
  const info = await scanSessionFileInfo(session.path);
  const catalog = { ...session, name: info.name, firstMessage: info.firstMessage };
  assert.deepEqual((await searchSessionContents([catalog], "中文 planning")).results, [{
    session: catalog, titleOnly: true, before: "Generated ", match: "中文", after: " Planning",
  }]);
  assert.deepEqual((await searchSessionContents([catalog], "Old title")).results, []);
  assert.deepEqual((await searchSessionContents([catalog], "cancelled", AbortSignal.abort())).results, []);

  const both = { ...catalog, name: "unrelated prompt" };
  const hits = (await searchSessionContents([both], "prompt")).results;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].titleOnly, undefined);
  assert.equal(hits[0].blockIndex, 0);
});

test("title fallback shares the sidebar's short preview and id fallback", async (t) => {
  const session = fixture(t, [], { firstMessage: "Visible title " + "x".repeat(60) + " hidden suffix" });
  assert.equal((await searchSessionContents([session], "visible")).results[0].titleOnly, true);
  assert.deepEqual((await searchSessionContents([session], "hidden suffix")).results, []);
  const unnamed = { ...session, firstMessage: "", id: "id-fallback-123456" };
  assert.equal((await searchSessionContents([unnamed], "id-fallback")).results[0].match, "id-fallback");
});

test("identifies the matching text block across thinking, tools and multiple text blocks", async (t) => {
  const session = fixture(t, [message("assistant", [
    { type: "thinking", thinking: "pi-cwd-spark" },
    { type: "text", text: "earlier text" },
    { type: "toolCall", name: "read", arguments: {} },
    { type: "text", text: "正文 pi-cwd-spark" },
    { type: "text", text: "later text" },
  ])]);
  for (const [query, index] of [["pi-cwd-spark", 3], ["earlier text", 1], ["later text", 4], ["spark\nlater", 3]]) {
    assert.equal((await searchSessionContents([session], query)).results[0].blockIndex, index, query);
  }
});

test("searches historical text, excluding tools, thinking, images, summaries and transient sessions", async (t) => {
  const hidden = fixture(t, [
    message("toolResult", "needle"),
    message("assistant", [{ type: "thinking", thinking: "needle" }, { type: "toolCall", arguments: { text: "needle" } }, { type: "image", data: "needle" }]),
    { type: "compaction", summary: "needle" },
    { type: "custom", data: "needle" },
    message("user", null),
    null,
  ]);
  assert.deepEqual((await searchSessionContents([hidden], "needle")).results, []);
  const history = fixture(t, [message("user", "needle before compaction"), { type: "compaction", summary: "summary" }, message("user", "current")]);
  assert.equal((await searchSessionContents([history], "needle")).results.length, 1);
  assert.deepEqual((await searchSessionContents([{ ...history, transient: true }], "needle")).results, []);
});

test("keeps Unicode offsets correct and bounds snippets around the actual match", async (t) => {
  const session = fixture(t, [message("user", `${"x".repeat(200)}\n\u0130 中文 NEEDLE \n${"y".repeat(200)}`)]);
  const result = await searchSessionContents([session], "needle");
  assert.equal(result.results[0].match, "NEEDLE");
  assert.ok(result.results[0].before.startsWith("…"));
  assert.ok(result.results[0].after.endsWith("…"));
  assert.ok(result.results[0].before.length <= 83);
  assert.doesNotMatch(result.results[0].before, /\n/);
  assert.equal((await searchSessionContents([session], "中文")).results[0].match, "中文");

  // Both 80-unit cuts land inside an emoji: drop it whole, never half.
  const emoji = fixture(t, [message("user", `a😀${"x".repeat(79)}NEEDLE${"y".repeat(79)}😀b`)]);
  const hit = (await searchSessionContents([emoji], "needle")).results[0];
  assert.deepEqual([hit.before, hit.after], [`…${"x".repeat(79)}`, `${"y".repeat(79)}…`]);
});

test("skips malformed lines and reports unreadable content as incomplete", async (t) => {
  const session = fixture(t, [message("user", "needle")]);
  const missing = { ...session, id: "missing", path: join(session.cwd, "missing.jsonl") };
  const result = await searchSessionContents([missing, session], "needle");
  assert.equal(result.results.length, 1);
  assert.equal(result.truncated, true);
  writeFileSync(session.path, `invalid\n${JSON.stringify(message("user", "needle"))}\n{"type":`);
  assert.equal((await searchSessionContents([session], "needle")).results.length, 1);
});

test("handles empty, oversized and cancelled queries without reading a session", async (t) => {
  const session = fixture(t, [message("user", "needle")]);
  assert.deepEqual(await searchSessionContents([session], "  "), { results: [], truncated: false });
  await assert.rejects(searchSessionContents([session], "x".repeat(201)), RangeError);
  assert.deepEqual(await searchSessionContents([session], "needle", AbortSignal.abort()), { results: [], truncated: true });
});

test("the byte cap prevents caching even when it falls on a line boundary", async (t) => {
  const reads = trackReads(t);
  const session = fixture(t, []);
  const line = JSON.stringify(message("user", "x".repeat(512 * 1024))) + "\n";
  const prefix = line.repeat(Math.floor(64 * 1024 * 1024 / line.length));
  const tail = (JSON.stringify(message("user", "")) + "\n").padStart(64 * 1024 * 1024 - prefix.length);
  writeFileSync(session.path, prefix + tail + JSON.stringify(message("user", "needle")));
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await searchSessionContents([session], "needle"), { results: [], truncated: true });
  }
  assert.deepEqual(reads, [session.path, session.path]);
});

test("checks the deadline inside the final file and does not keep the interrupted scan", async (t) => {
  const reads = trackReads(t);
  const session = fixture(t, [message("user", "no match"), message("user", "needle")]);
  let ticks = 0;
  const clock = t.mock.method(Date, "now", () => ++ticks <= 3 ? 0 : 11_000);
  assert.deepEqual(await searchSessionContents([session], "needle"), { results: [], truncated: true });
  clock.mock.restore();
  assert.equal((await searchSessionContents([session], "needle")).results.length, 1);
  assert.deepEqual(reads, [session.path, session.path]);
});

test("searches every listed session and reports the result cap", async (t) => {
  const session = fixture(t, [message("user", "needle")]);
  const sessions = Array.from({ length: 501 }, (_, index) => ({ ...session, id: String(index) }));
  assert.deepEqual(await searchSessionContents(sessions, "absent"), { results: [], truncated: false });
  const oldest = fixture(t, [message("user", "only the oldest says haystack")], { id: "oldest", modified: "2020-01-01" });
  const reached = await searchSessionContents([...sessions, oldest], "haystack");
  assert.deepEqual(reached.results.map((hit) => hit.session.id), ["oldest"]);
  assert.equal(reached.truncated, false);
  const capped = await searchSessionContents(sessions, "needle");
  assert.equal(capped.results.length, 30);
  assert.equal(capped.truncated, true);
  assert.equal((await searchSessionContents(sessions.slice(0, 30), "needle")).truncated, false);
});

test("past the newest 500 sessions, a full cache ends the search", async (t) => {
  const big = fixture(t, [message("user", "x".repeat(30 * 1024 * 1024))], { id: "big", modified: "2026-03-01" });
  const small = fixture(t, [message("user", "filler")]);
  const fill = (count) => Array.from({ length: count }, (_, index) => ({ ...small, id: `fill-${index}`, modified: "2026-02-01" }));
  const late = fixture(t, [message("user", "y".repeat(4 * 1024 * 1024))], { id: "late", modified: "2025-02-01" });
  const last = fixture(t, [message("user", "needle")], { id: "last", modified: "2025-01-01" });

  assert.deepEqual(await searchSessionContents([big, ...fill(499), late, last], "needle"), { results: [], truncated: true });
  // Nothing is left out when the session that did not fit is the oldest one.
  assert.equal((await searchSessionContents([big, ...fill(499), late], "absent")).truncated, false);
  // Among the newest 500, one that does not fit leaves older ones searched.
  for (let round = 0; round < 2; round++) {
    const reached = await searchSessionContents([big, { ...late, modified: "2026-02-15" }, ...fill(510), last], "needle");
    assert.deepEqual(reached.results.map((hit) => hit.session.id), ["last"]);
    assert.equal(reached.truncated, false);
  }
});

test("U+2028 and U+2029 inside a message do not split its line, also with CRLF endings", async (t) => {
  const reads = trackReads(t);
  const session = fixture(t, []);
  // Longer than one stream chunk, with multi-byte characters across the cut.
  const text = `before\u2028needle\u2029${"中".repeat(50_000)} tail`;
  writeFileSync(session.path, `${JSON.stringify({ ...message("user", text), id: "sep" })}\r\n${JSON.stringify(message("assistant", "last line"))}`);
  assert.equal((await searchSessionContents([session], "needle")).results[0]?.entryId, "sep");
  assert.equal((await searchSessionContents([session], '"中 tail"')).results.length, 1);
  assert.equal((await searchSessionContents([session], "last line")).results.length, 1);
  assert.deepEqual(reads, [session.path], "a complete scan is cached");
});

test("a side chat is searched only after its last boundary, and by its own name", async (t) => {
  const boundary = { type: "custom_message", customType: "pi-web:side", content: "<side-chat>", display: false };
  const side = { relation: { kind: "side", parentSessionId: "main" }, firstMessage: "inherited question" };
  const inherited = fixture(t, [
    message("user", "inherited alpha"),
    boundary,
    { ...message("assistant", "own beta"), id: "own" },
  ], { ...side, name: "旁问：gamma" });
  assert.deepEqual((await searchSessionContents([inherited], "alpha")).results, []);
  assert.equal((await searchSessionContents([inherited], "beta")).results[0]?.entryId, "own");
  assert.equal((await searchSessionContents([inherited], "gamma beta")).results.length, 1, "name and own text AND together");
  assert.deepEqual((await searchSessionContents([inherited], "inherited")).results, [], "the inherited first message is not its title");

  // A nested side chat's copy holds its parent side chat's boundary and text too.
  const nested = fixture(t, [
    message("user", "main alpha"),
    boundary,
    message("assistant", "parent side beta"),
    boundary,
    message("assistant", "nested gamma"),
  ], { ...side, name: "Side chat" });
  assert.deepEqual((await searchSessionContents([nested], "beta")).results, []);
  assert.equal((await searchSessionContents([nested], "gamma")).results.length, 1);
  assert.deepEqual((await searchSessionContents([nested], "side chat")).results, [], "a placeholder name is app text");

  // Without a boundary nothing is its own, not even the name.
  const broken = fixture(t, [message("user", "alpha")], { ...side, name: "旁问：alpha" });
  assert.deepEqual((await searchSessionContents([broken], "alpha")).results, []);
  assert.deepEqual((await searchSessionContents([broken], "alpha")).results, [], "a cached side chat still needs a boundary");

  // Text that only mentions the boundary type is no boundary.
  const mention = fixture(t, [message("user", "about pi-web:side here"), message("assistant", "alpha")], { ...side, name: "旁问：x" });
  assert.deepEqual((await searchSessionContents([mention], "alpha")).results, []);
});

test("non-text fast path preserves active branch links and the last side boundary", async (t) => {
  const entry = (id, parentId, role, content) => ({
    type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message: { role, content },
  });
  const boundary = (id, parentId) => ({ type: "custom_message", id, parentId, customType: "pi-web:side" });
  const call = { type: "toolCall", name: "write", arguments: { text: "hidden-call" } };
  const entries = [
    boundary("first", null),
    entry("old", "first", "user", "inherited"),
    boundary("last", "old"),
    entry("root", "last", "user", "alpha"),
    entry("other", "root", "assistant", "abandoned"),
    entry("call", "root", "assistant", [call]),
    entry("result", "call", "toolResult", [{ type: "text", text: "hidden-result" }]),
    entry("reply", "result", "assistant", [call, { text: "beta", type: "text" }]),
  ];
  const side = { relation: { kind: "side", parentSessionId: "main" } };
  const compact = fixture(t, entries, side);
  // Put the links last to force the ordinary JSON path for comparison.
  const reordered = fixture(t, entries.map(({ id, parentId, ...rest }) => ({ ...rest, id, parentId })), side);
  const parse = t.mock.method(JSON, "parse");
  const result = await searchSessionContents([compact], "alpha beta");
  const parsedIds = parse.mock.calls.map((call) => call.result?.id);
  parse.mock.restore();
  assert.equal(result.results[0]?.entryId, "root");
  assert.ok(!parsedIds.includes("call"));
  assert.ok(!parsedIds.includes("result"));
  assert.ok(parsedIds.includes("reply"));
  for (const query of ["alpha beta", "abandoned beta", "hidden-call", "hidden-result", "inherited"]) {
    const { results } = await searchSessionContents([compact, reordered], query);
    assert.deepEqual(results.map((hit) => hit.entryId), query === "alpha beta" ? ["root", "root"] : [], query);
  }
});

test("a side chat read only up to the byte budget confirms no match", async (t) => {
  const boundary = { type: "custom_message", customType: "pi-web:side", content: "<side-chat>", display: false };
  // The parent side chat's boundary and text fit in the budget; the nested chat's own boundary does not.
  const filler = message("assistant", "x".repeat(65 * 1024 * 1024));
  const session = fixture(t, [boundary, message("assistant", "parent side alpha"), filler, boundary, message("assistant", "own")],
    { relation: { kind: "side", parentSessionId: "main" }, name: "Side chat" });
  const result = await searchSessionContents([session], "alpha");
  assert.deepEqual(result.results, []);
  assert.equal(result.truncated, true);
});

test("reuses complete text with original navigation and post-ANSI snippets", async (t) => {
  const reads = trackReads(t);
  const session = fixture(t, [
    { ...message("assistant", [{ type: "thinking" }, { type: "text", text: "see \x1b[1mneed\x1b[22mle here" }]), id: "styled" },
    message("user", "beta is in a later message"),
  ], { name: "Release notes" });
  const query = "needle beta release";
  const cold = await searchSessionContents([session], query);
  assert.deepEqual(cold, { results: [{ session, entryId: "styled", blockIndex: 1, before: "see ", match: "needle", after: " here" }], truncated: false });
  await searchSessionContents([session], "absent");
  assert.deepEqual(await searchSessionContents([session], query), cold);
  assert.deepEqual(reads, [session.path]);
});

test("rereads after a size-only change or an mtime-only change", async (t) => {
  const reads = trackReads(t);
  const session = fixture(t, [message("user", "old text")]);
  const stamp = 1_600_000_000;
  utimesSync(session.path, stamp, stamp);
  await searchSessionContents([session], "absent");
  appendFileSync(session.path, JSON.stringify(message("user", "grown text")) + "\n");
  utimesSync(session.path, stamp, stamp);
  assert.equal((await searchSessionContents([session], "grown")).results.length, 1);

  await searchSessionContents([session], "absent");
  utimesSync(session.path, stamp + 1, stamp + 1);
  assert.equal((await searchSessionContents([session], "grown")).results.length, 1);
  assert.deepEqual(reads, Array(3).fill(session.path));
});

test("caches completed hits and lines over 1 MiB while refusing scans that skipped malformed JSON", async (t) => {
  const reads = trackReads(t);
  const early = fixture(t, [message("user", "first"), message("user", "second")]);
  assert.equal((await searchSessionContents([early], "first")).results.length, 1);
  assert.equal((await searchSessionContents([early], "second")).results.length, 1);
  assert.deepEqual(reads.splice(0), [early.path]);

  const malformed = fixture(t, [message("user", "ok")]);
  appendFileSync(malformed.path, '{"type":');
  const long = fixture(t, [message("user", "x".repeat(1024 * 1024))]);
  for (const [session, expectedReads] of [[malformed, 2], [long, 1]]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await searchSessionContents([session], "absent"), { results: [], truncated: false });
    }
    assert.deepEqual(reads.splice(0), Array(expectedReads).fill(session.path));
  }
});

test("a side chat replays only its last segment, and changing read mode always misses", async (t) => {
  const reads = trackReads(t);
  const boundary = { type: "custom_message", customType: "pi-web:side" };
  const plain = fixture(t, [message("user", "inherited"), boundary, message("assistant", "parent segment"), boundary, message("user", "own words")], { name: "Side topic" });
  const side = { ...plain, relation: { kind: "side", parentSessionId: "parent" } };
  await searchSessionContents([plain], "absent");
  assert.deepEqual((await searchSessionContents([side], "inherited")).results, []);
  assert.deepEqual((await searchSessionContents([side], "parent segment")).results, []);
  assert.equal((await searchSessionContents([side], "topic own")).results.length, 1);
  assert.equal((await searchSessionContents([side], "topic")).results[0].titleOnly, true);
  assert.equal((await searchSessionContents([plain], "inherited")).results.length, 1);
  assert.deepEqual(reads, Array(3).fill(plain.path));
});

test("forgets cached transcripts outside the current search listing", async (t) => {
  const reads = trackReads(t);
  const session = fixture(t, [message("user", "needle")]);
  await searchSessionContents([session], "absent");
  await searchSessionContents([], "absent");
  assert.equal((await searchSessionContents([session], "needle")).results.length, 1);
  assert.deepEqual(reads, [session.path, session.path]);
});

test("an in-flight scan cannot restore a pruned transcript", async (t) => {
  const session = fixture(t, [message("user", "needle")]);
  let pruned;
  trackRead = () => { pruned = searchSessionContents([], "absent"); };
  await searchSessionContents([session], "absent");
  assert.ok(pruned);
  await pruned;

  const reads = trackReads(t);
  assert.equal((await searchSessionContents([session], "needle")).results.length, 1);
  assert.deepEqual(reads, [session.path]);
});

test("only evicts older cached text, and only if it frees enough space", async (t) => {
  const reads = trackReads(t);
  const line = message("user", "x".repeat(512 * 1024));
  const large = (mib, day) => fixture(t, Array(mib * 2).fill(line), { modified: `2026-01-0${day}` });
  const oldest = large(4, 1);
  const middle = large(8, 2);
  const newer = large(13, 3);
  const newest = large(13, 4);
  const fresh = large(8, 5);
  await searchSessionContents([oldest, newer, newest], "absent");
  assert.deepEqual(reads.splice(0), [newest.path, newer.path, oldest.path]);

  const window = [oldest, middle, newer, newest];
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await searchSessionContents(window, "absent"), { results: [], truncated: false });
    assert.deepEqual(reads.splice(0), [middle.path]);
  }

  const expanded = [...window, fresh];
  await searchSessionContents(expanded, "absent");
  assert.deepEqual(reads.splice(0), [fresh.path, newer.path, middle.path, oldest.path]);
  await searchSessionContents(expanded, "absent");
  assert.deepEqual(reads, [newer.path, oldest.path]);
});

test("excludes subagents and routine-only runs, ranks title > single-message > cross-message, and finds titles past 500", async (t) => {
  const subagent = fixture(t, [message("user", "alpha beta")], {
    id: "sub",
    modified: "2026-05-01",
    relation: { kind: "subagent", parentSessionId: "main", profile: "explore", description: "scan", status: "completed" },
  });
  const routineOnly = fixture(t, [message("user", "alpha beta")], {
    id: "routine",
    modified: "2026-05-01",
    routineRunOnly: true,
  });
  const scattered = fixture(t, [
    { ...message("user", "alpha only"), id: "m1" },
    { ...message("assistant", "beta later"), id: "m2" },
  ], { id: "scattered", modified: "2026-04-03" });
  const dense = fixture(t, [
    { ...message("user", "alpha Mentioned"), id: "d1" },
    { ...message("assistant", "alpha and beta together"), id: "d2" },
  ], { id: "dense", modified: "2026-04-02" });
  const titled = fixture(t, [message("user", "body")], { id: "titled", name: "Alpha Beta Design", modified: "2026-04-01" });

  const ranked = await searchSessionContents([subagent, routineOnly, scattered, dense, titled], "alpha beta");
  assert.deepEqual(ranked.results.map((r) => r.session.id), ["titled", "dense", "scattered"]);
  assert.equal(ranked.results[1].entryId, "d2");

  const filler = fixture(t, [message("user", "unrelated")], { id: "f" });
  const many = Array.from({ length: 505 }, (_, i) => ({ ...filler, id: `f-${i}`, modified: `2026-03-${String((i % 28) + 1).padStart(2, "0")}` }));
  const ancientTitled = fixture(t, [message("user", "body")], { id: "ancient", name: "Unique Ancient Topic", modified: "2025-01-01" });
  const tailHit = await searchSessionContents([...many, ancientTitled], "Unique Ancient");
  assert.equal(tailHit.results[0]?.session.id, "ancient");
  assert.equal(tailHit.results[0]?.titleOnly, true);
});

test("prefers active-branch hits, strips skill expansion bodies, deduplicates forks, and scopes by project name", async (t) => {
  const branched = fixture(t, [
    { type: "message", id: "abandoned", parentId: null, message: { role: "user", content: "needle in abandoned branch" } },
    { type: "message", id: "active-root", parentId: null, message: { role: "user", content: "fresh start" } },
    { type: "message", id: "active-hit", parentId: "active-root", message: { role: "assistant", content: "needle in active branch" } },
  ], { id: "branched" });
  assert.equal((await searchSessionContents([branched], "needle")).results[0]?.entryId, "active-hit");

  const skillPrompt = `<skill name="ponytail" location="/skills/SKILL.md">\nReferences are relative to /skills.\n\nSecretBoilerplateToken inside skill body\n</skill>\n\nFix html search`;
  const withSkill = fixture(t, [message("user", skillPrompt)], { id: "skilled" });
  assert.equal((await searchSessionContents([withSkill], "SecretBoilerplateToken")).results.length, 0);
  assert.equal((await searchSessionContents([withSkill], "ponytail html")).results.length, 1);

  const parent = fixture(t, [
    { type: "session", id: "parent", timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "message", id: "shared", timestamp: "2026-01-01T00:01:00.000Z", message: { role: "user", content: "shared topic" } },
  ], { id: "parent", modified: "2026-01-01T00:01:00.000Z" });
  const fork = fixture(t, [
    { type: "session", id: "fork", timestamp: "2026-01-02T00:00:00.000Z" },
    { type: "message", id: "shared", timestamp: "2026-01-01T00:01:00.000Z", message: { role: "user", content: "shared topic" } },
    { type: "message", id: "fork-own", timestamp: "2026-01-02T00:01:00.000Z", message: { role: "user", content: "diverged work" } },
  ], { id: "fork", parentSessionId: "parent", relation: { kind: "fork", originSessionId: "parent" }, modified: "2026-01-02T00:01:00.000Z" });
  assert.deepEqual((await searchSessionContents([parent, fork], "shared")).results.map((r) => r.session.id), ["parent"]);
  assert.deepEqual((await searchSessionContents([fork], "shared")).results.map((r) => r.session.id), ["fork"], "orphan fork still searchable");
  assert.deepEqual((await searchSessionContents([parent, fork], "diverged")).results.map((r) => r.session.id), ["fork"]);

  const holdings = fixture(t, [
    { type: "message", id: "tool-1", message: { role: "toolResult", content: "x".repeat(1024 * 1024 + 50) } },
    { type: "message", id: "u-1", message: { role: "user", content: "检查归因报告" } },
  ], { id: "h1", cwd: "/work/holdings-report", projectRoot: "/work/holdings-report", projectKey: "/work/holdings-report" });
  const byDir = await searchSessionContents([holdings], "holdings 归因");
  assert.equal(byDir.results.length, 1);
  assert.equal(byDir.truncated, false);
  const projectNames = { "/work/holdings-report": "持仓周报" };
  assert.equal((await searchSessionContents([holdings], "持仓周报 归因", undefined, { projectNames })).results.length, 1);
  assert.equal((await searchSessionContents([holdings], "holdings 归因", undefined, { projectNames })).results.length, 1);
});

test("handles multi-MiB inline base64 images, branch isolation, fork suffixes, project-term tiers, side preemption, and byte caps", async (t) => {
  const reads = trackReads(t);
  const bigBase64 = "A".repeat(8 * 1024 * 1024);
  const withBigImage = fixture(t, [
    {
      type: "message",
      id: "img-msg",
      message: {
        role: "user",
        content: [
          { type: "image", mimeType: "image/png", data: bigBase64 },
          { type: "text", text: "caption-token beside screenshot" },
        ],
      },
    },
    { type: "message", id: "after-img", parentId: "img-msg", message: { role: "assistant", content: "followup-token after image" } },
  ], { id: "big-img" });
  assert.equal((await searchSessionContents([withBigImage], "caption-token")).results[0]?.entryId, "img-msg");
  assert.equal((await searchSessionContents([withBigImage], "followup-token")).results[0]?.entryId, "after-img");
  assert.deepEqual(reads.splice(0), [withBigImage.path]);

  const splitBranches = fixture(t, [
    { type: "message", id: "b1", parentId: null, message: { role: "user", content: "only-alpha" } },
    { type: "message", id: "b2", parentId: null, message: { role: "user", content: "only-beta" } },
  ], { id: "split" });
  assert.equal((await searchSessionContents([splitBranches], "only-alpha only-beta")).results.length, 0);
  const inactiveHit = (await searchSessionContents([splitBranches], "only-alpha")).results[0];
  assert.equal(inactiveHit?.session.id, "split");
  assert.equal(inactiveHit?.entryId, undefined);

  const parent = fixture(t, [{ type: "session", id: "p", timestamp: "2026-01-01T00:00:00.000Z" }], { id: "p", name: "Original topic" });
  const renamedFork = fixture(t, [{ type: "session", id: "rf", timestamp: "2026-01-02T00:00:00.000Z" }], {
    id: "rf",
    name: "Custom fork exploration",
    parentSessionId: "p",
    relation: { kind: "fork", originSessionId: "p" },
  });
  const defaultFork = fixture(t, [{ type: "session", id: "df", timestamp: "2026-01-02T00:00:00.000Z" }], {
    id: "df",
    name: "Fork: Original topic · 1a2b",
    parentSessionId: "p",
    relation: { kind: "fork", originSessionId: "p" },
  });
  assert.deepEqual((await searchSessionContents([parent, renamedFork], "Custom exploration")).results.map((r) => r.session.id), ["rf"]);
  assert.deepEqual((await searchSessionContents([parent, defaultFork], "Original topic")).results.map((r) => r.session.id), ["p"]);
  const forkSuffixHit = (await searchSessionContents([parent, defaultFork], "1a2b")).results;
  assert.deepEqual(forkSuffixHit.map((r) => r.session.id), ["df"]);
  assert.equal(forkSuffixHit[0]?.match, "1a2b");
  assert.deepEqual((await searchSessionContents([parent, defaultFork], "Original topic 1a2b")).results.map((r) => r.session.id), ["df"]);

  const fakeDense = fixture(t, [
    message("user", "atlas red"),
    message("assistant", "blue"),
  ], { id: "fake-dense", cwd: "/work/atlas", projectRoot: "/work/atlas", modified: "2026-04-03" });
  const realDenseTitledProject = fixture(t, [
    message("user", "red and blue together"),
  ], { id: "real-dense-titled", name: "atlas", cwd: "/work/atlas", projectRoot: "/work/atlas", modified: "2026-04-01" });
  assert.deepEqual(
    (await searchSessionContents([fakeDense, realDenseTitledProject], "atlas red blue")).results.map((r) => r.session.id),
    ["real-dense-titled", "fake-dense"],
  );

  const boundary = { type: "custom_message", customType: "pi-web:side", content: "<side-chat>", display: false };
  const newestSide = fixture(t, [boundary, message("user", "body")], {
    id: "newest-side",
    name: "旁问：Shared Title",
    relation: { kind: "side", parentSessionId: "p" },
    modified: "2026-06-01",
  });
  const olderMains = Array.from({ length: 30 }, (_, i) => ({
    ...parent,
    id: `old-${i}`,
    name: "Shared Title",
    modified: `2026-05-${String((i % 28) + 1).padStart(2, "0")}`,
  }));
  const sideFirst = await searchSessionContents([newestSide, ...olderMains], "Shared Title");
  assert.equal(sideFirst.results[0]?.session.id, "newest-side");

  const slowNew = fixture(t, [message("user", "first"), message("user", "second")], { id: "slow-new", modified: "2026-05-02" });
  const olderTitled = fixture(t, [message("user", "body")], { id: "older-titled", name: "Preserved Title Match", modified: "2026-05-01" });
  let ticks = 0;
  const clock = t.mock.method(Date, "now", () => ++ticks <= 2 ? 0 : 11_000);
  const timedOut = await searchSessionContents([slowNew, olderTitled], "Preserved Title");
  clock.mock.restore();
  assert.equal(timedOut.truncated, true);
  assert.deepEqual(timedOut.results.map((r) => r.session.id), ["older-titled"]);

  const cappedHit = fixture(t, [], { id: "capped-hit", name: "alpha" });
  const padLine = JSON.stringify(message("user", "x".repeat(512 * 1024))) + "\n";
  writeFileSync(
    cappedHit.path,
    JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "alpha" } }) + "\n"
      + JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: { role: "assistant", content: "early-capped-needle" } }) + "\n"
      + padLine.repeat(129),
  );
  const cappedRes = await searchSessionContents([cappedHit], "alpha early-capped-needle");
  assert.equal(cappedRes.truncated, true);
  assert.equal(cappedRes.results[0]?.session.id, "capped-hit");
  assert.equal(cappedRes.results[0]?.match, "early-capped-needle");
  assert.equal(cappedRes.results[0]?.entryId, undefined);
});
