import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { buildUsageRecords, summarizeSessionUsage } = await jiti.import("./usage-stats.ts");
const { dayKey, periodsBetween, rangeStart, streaks } = await jiti.import("./usage-view.ts");

const header = (timestamp) => JSON.stringify({ type: "session", id: "s", timestamp, cwd: "/repo" });
const assistant = (timestamp, model, usage) => JSON.stringify({
  type: "message",
  message: { role: "assistant", provider: "p", model, timestamp, usage },
});

test("a fork's copied history (older than its header) is not counted", () => {
  const start = Date.parse("2026-01-02T00:00:00Z");
  const usage = { input: 10, output: 5, cacheRead: 100, cacheWrite: 1, cost: { total: 0.5 } };
  const text = [
    header(new Date(start).toISOString()),
    assistant(start - 1000, "m", usage), // copied from the parent
    assistant(start + 1000, "m", usage),
    assistant(start + 2000, "m", usage),
    JSON.stringify({ type: "message", message: { role: "user", content: "usage" } }),
  ].join("\n");
  const { cwd, rows } = summarizeSessionUsage(text);
  assert.equal(cwd, "/repo");
  assert.deepEqual(rows, [{
    day: dayKey(new Date(start + 1000)), hour: new Date(start + 1000).getHours(), provider: "p", model: "m",
    messages: 2, input: 20, output: 10, cacheRead: 200, cacheWrite: 2, recordedCost: 1,
  }]);
});

test("records reprice at current rates, fall back to recorded cost, else count as unpriced", () => {
  const row = (model, recordedCost, hour) => ({
    day: "2026-01-02", hour, provider: "p", model, messages: 1,
    input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 0, recordedCost,
  });
  const records = buildUsageRecords(
    [
      { cwd: "/a/wt", rows: [row("priced", 99, 9), row("priced", 99, 9)] },
      { cwd: "", rows: [row("recorded", 2), row("free", 0, 10), row("vendor/priced", 0, 9)] },
    ],
    (_provider, model) => (model === "priced" || model === "vendor/priced" ? { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 } : null),
    (cwd) => (cwd === "/a/wt" ? "/a" : cwd),
  );
  const byModel = Object.fromEntries(records.map((r) => [`${r.model}@${r.project}`, r]));
  assert.equal(byModel["priced@/a"].cost, 22.2); // two files merged into one bucket
  assert.equal(byModel["priced@"].cost, 11.1); // vendor prefix dropped, priced by the full id
  assert.equal(records.some((r) => r.model.includes("/")), false);
  const byName = Object.fromEntries(records.map((r) => [r.model, r]));
  assert.equal(byName.recorded.cost, 2);
  assert.equal(byName.recorded.hour, null); // v1 rows carry no hour
  assert.equal(byName.free.unpriced, 1);
});

test("view helpers: ranges include today, periods cover gaps, streaks tolerate an idle today", () => {
  const today = new Date(2026, 0, 10);
  assert.equal(rangeStart("7d", today), "2026-01-04");
  assert.equal(rangeStart("all", today), null);
  assert.deepEqual(periodsBetween("2026-01-05", "2026-01-19", "week"), ["2026-01-05", "2026-01-12", "2026-01-19"]);
  assert.deepEqual(periodsBetween("2025-12-31", "2026-02-01", "month"), ["2025-12", "2026-01", "2026-02"]);
  assert.deepEqual(streaks(new Set(["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-08", "2026-01-09"]), today), { current: 2, longest: 3 });
});

test("rows of a deleted session stay in the persistent cache", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "usage-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piUsageCache = undefined;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    globalThis.__piUsageCache = undefined;
    rmSync(agentDir, { recursive: true, force: true });
  });
  const { cachedSessionUsage, recordUsageBeforeDelete, startUsageScan } = await jiti.import("./usage-stats.ts");
  const models = () => cachedSessionUsage().flatMap((s) => s.rows.map((r) => r.model)).sort();
  const dir = join(agentDir, "sessions", "--p--");
  mkdirSync(dir, { recursive: true });
  const start = Date.parse("2026-01-02T00:00:00Z");
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const scanned = join(dir, "a.jsonl");
  const unscanned = join(dir, "b.jsonl");
  writeFileSync(scanned, [header(new Date(start).toISOString()), assistant(start + 1, "m", usage)].join("\n"));
  await startUsageScan().promise;
  assert.deepEqual(models(), ["m"]);

  writeFileSync(unscanned, [header(new Date(start).toISOString()), assistant(start + 1, "n", usage)].join("\n"));
  recordUsageBeforeDelete([unscanned]);
  rmSync(scanned);
  rmSync(unscanned);
  globalThis.__piUsageCache = undefined; // reload from disk, like a restarted server
  await startUsageScan().promise;
  assert.deepEqual(models(), ["m", "n"]);
});

test("model timing joins its assistant message's bucket; a fork's copied calls drop out", () => {
  const start = Date.parse("2026-01-02T00:00:00Z");
  const usage = (output) => ({ input: 1, output, cacheRead: 0, cacheWrite: 0 });
  const timing = (calls) => JSON.stringify({ type: "custom", customType: "pi-web:model-timing", data: { v: 1, calls } });
  const text = [
    header(new Date(start).toISOString()),
    assistant(start - 1000, "m", usage(7)), // copied from the parent
    timing([{ at: start - 1000, ttft: 9_000, gen: 9_000 }]),
    assistant(start + 1000, "m", usage(60)),
    timing([{ at: start + 1000, ttft: 800, gen: 3_000 }]),
    assistant(start + 1500, "m", usage(0)),
    assistant(start + 1800, "m", usage(10)),
    timing([{ at: start + 1500, ttft: 200, gen: 500 }, { at: start + 1800, ttft: 100, gen: 50 }]),
    assistant(start + 2000, "m", usage(40)),
    timing([{ at: start + 2000, ttft: 400, gen: 1_000 }, { at: start + 9999, ttft: 1, gen: 1 }]),
    assistant(start + 3000, "m", usage(5)), // aborted/unrecorded call: usage counts, timing does not
  ].join("\n");
  const [row] = summarizeSessionUsage(text).rows;
  assert.equal(row.messages, 5);
  assert.deepEqual(row.timing, { calls: 4, ttftMs: 1_500, genMs: 4_000, genTokens: 100 });

  const [record] = buildUsageRecords([{ cwd: "/repo", rows: [row, { ...row, timing: undefined }] }], () => null, (cwd) => cwd);
  assert.deepEqual(
    { timedCalls: record.timedCalls, ttftMs: record.ttftMs, genMs: record.genMs, genTokens: record.genTokens },
    { timedCalls: 4, ttftMs: 1_500, genMs: 4_000, genTokens: 100 },
  );
});

test("cache entries summarized before model timing are rescanned", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "usage-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piUsageCache = undefined;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    globalThis.__piUsageCache = undefined;
    rmSync(agentDir, { recursive: true, force: true });
  });
  const { cachedSessionUsage, startUsageScan } = await jiti.import("./usage-stats.ts");
  const { statSync } = await import("node:fs");
  const dir = join(agentDir, "sessions", "--p--");
  mkdirSync(dir, { recursive: true });
  const start = Date.parse("2026-01-02T00:00:00Z");
  const file = join(dir, "a.jsonl");
  writeFileSync(file, [
    header(new Date(start).toISOString()),
    assistant(start + 1, "m", { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify({ type: "custom", customType: "pi-web:model-timing", data: { v: 1, calls: [{ at: start + 1, ttft: 500, gen: 1_000 }] } }),
  ].join("\n"));
  const { size, mtimeMs } = statSync(file);
  // What the installed (pre-timing) service writes: same version, no `timed`, no timing.
  writeFileSync(join(agentDir, "pi-web-usage-cache.json"), JSON.stringify({
    version: 2,
    files: { [file]: { size, mtimeMs, cwd: "/repo", rows: [{ day: "2026-01-02", hour: 0, provider: "p", model: "m", messages: 1, input: 1, output: 10, cacheRead: 0, cacheWrite: 0, recordedCost: 0 }] } },
  }));
  await startUsageScan().promise;
  assert.deepEqual(cachedSessionUsage()[0].rows[0].timing, { calls: 1, ttftMs: 500, genMs: 1_000, genTokens: 10 });
});

test("antigravity uses billed totals, recovers legacy scaled rows, skips zero toolUse steps, and sums turn genMs", () => {
  const start = Date.parse("2026-01-02T01:00:00Z");
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const agyMsg = (timestamp, stopReason, usage) => JSON.stringify({
    type: "message",
    message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason, timestamp, usage },
  });
  const userMsg = (timestamp) => JSON.stringify({ type: "message", message: { role: "user", content: "hi", timestamp } });
  const timing = (calls) => JSON.stringify({ type: "custom", customType: "pi-web:model-timing", data: { v: 1, calls } });

  const text = [
    header(new Date(start).toISOString()),
    userMsg(start + 100),
    // Turn 1 (legacy antigravity without `billed`): two zero toolUse steps + closing stop message with burst gen=10ms.
    agyMsg(start + 1_000, "toolUse", zeroUsage),
    agyMsg(start + 2_000, "toolUse", zeroUsage),
    agyMsg(start + 3_000, "stop", {
      input: 10_000, output: 1_000, cacheRead: 90_000, cacheWrite: 0, totalTokens: 100_000,
      cost: { input: 0.3, output: 0.015, cacheRead: 0.15, cacheWrite: 0, total: 0.465 },
    }),
    timing([
      { at: start + 1_000, ttft: 500, gen: 4_000 },
      { at: start + 2_000, ttft: 400, gen: 5_990 },
      { at: start + 3_000, ttft: 100, gen: 10 },
    ]),
    // Turn 2 (new antigravity with `billed`): context scaled to 50k, billed is 200k input + 1M cacheRead + 2k output.
    userMsg(start + 10_000),
    agyMsg(start + 11_000, "toolUse", zeroUsage),
    agyMsg(start + 12_000, "stop", {
      input: 5_000, output: 2_000, cacheRead: 45_000, cacheWrite: 0, totalTokens: 50_000,
      billed: { input: 200_000, output: 2_000, cacheRead: 1_000_000, cacheWrite: 0 },
      cost: { input: 0.6, output: 0.03, cacheRead: 0.15, cacheWrite: 0, total: 0.78 },
    }),
    timing([ { at: start + 11_000, ttft: 300, gen: 6_000 }, { at: start + 12_000, ttft: 200, gen: 4_000 }, ]),
    // Unfinished turn (toolUse only, no closing message): its gen must not leak into genMs.
    userMsg(start + 20_000),
    agyMsg(start + 21_000, "toolUse", zeroUsage),
    timing([{ at: start + 21_000, ttft: 500, gen: 8_000 }]),
  ].join("\n");

  const [row] = summarizeSessionUsage(text).rows;
  assert.equal(row.messages, 2, "zero toolUse mirror steps do not inflate message count");
  assert.deepEqual(row.timing, { calls: 6, ttftMs: 2_000, genMs: 20_000, genTokens: 3_000 });

  const [record] = buildUsageRecords(
    [{ cwd: "/repo", rows: [row] }],
    () => ({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 }),
    (cwd) => cwd,
  );
  // Turn 1 recovered from cost: 100k input + 1M cacheRead + 1k output; Turn 2 from billed: 200k input + 1M cacheRead + 2k output.
  assert.equal(record.input, 300_000);
  assert.equal(record.cacheRead, 2_000_000);
  assert.equal(record.output, 3_000);
  assert.ok(Math.abs(record.cost - (0.465 + 0.78)) < 1e-9);
  assert.equal(record.unpriced, 0);
});

test("cached antigravity sessions without `billed` flag are rescanned while other providers stay cached", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "usage-agy-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piUsageCache = undefined;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    globalThis.__piUsageCache = undefined;
    rmSync(agentDir, { recursive: true, force: true });
  });
  const { cachedSessionUsage, startUsageScan } = await jiti.import("./usage-stats.ts");
  const { statSync } = await import("node:fs");
  const dir = join(agentDir, "sessions", "--p--");
  mkdirSync(dir, { recursive: true });
  const start = Date.parse("2026-01-02T00:00:00Z");
  const agyFile = join(dir, "agy.jsonl");
  const otherFile = join(dir, "other.jsonl");
  writeFileSync(agyFile, [
    header(new Date(start).toISOString()),
    JSON.stringify({
      type: "message",
      message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "toolUse", timestamp: start + 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } },
    }),
    JSON.stringify({
      type: "message",
      message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", timestamp: start + 2, usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 0, cost: { input: 0.3, output: 0.00075, cacheRead: 0.15, cacheWrite: 0, total: 0.45075 } } },
    }),
  ].join("\n"));
  writeFileSync(otherFile, [header(new Date(start).toISOString()), assistant(start + 1, "m", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })].join("\n"));
  const agyStat = statSync(agyFile);
  const otherStat = statSync(otherFile);
  writeFileSync(join(agentDir, "pi-web-usage-cache.json"), JSON.stringify({
    version: 2,
    files: {
      [agyFile]: { size: agyStat.size, mtimeMs: agyStat.mtimeMs, cwd: "/repo", timed: true, rows: [{ day: "2026-01-02", hour: 0, provider: "antigravity", model: "gemini-4-neon", messages: 2, input: 100, output: 50, cacheRead: 900, cacheWrite: 0, recordedCost: 0.45075 }] },
      [otherFile]: { size: otherStat.size, mtimeMs: otherStat.mtimeMs, cwd: "/repo", timed: true, rows: [{ day: "2026-01-02", hour: 0, provider: "p", model: "sentinel", messages: 99, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, recordedCost: 0 }] },
    },
  }));
  await startUsageScan().promise;
  const rows = cachedSessionUsage().flatMap((s) => s.rows);
  const agyRow = rows.find((r) => r.provider === "antigravity");
  const otherRow = rows.find((r) => r.provider === "p");
  assert.equal(agyRow.messages, 1);
  assert.ok(agyRow.legacyScaled);
  assert.equal(otherRow.model, "sentinel", "non-antigravity cached entry was not rescanned unnecessarily");
});

test("non-antigravity zero toolUse stays counted; sibling branches, upward legacy scaling, and carried steer stay accurate", () => {
  const start = Date.parse("2026-01-02T02:00:00Z");
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const entry = (id, parentId, message) => JSON.stringify({ type: "message", id, parentId, timestamp: new Date(message.timestamp).toISOString(), message });
  const timing = (id, parentId, calls) => JSON.stringify({ type: "custom", id, parentId, customType: "pi-web:model-timing", data: { v: 1, calls } });

  const text = [
    header(new Date(start).toISOString()),
    entry("u1", null, { role: "user", content: "go", timestamp: start + 100 }),
    // Non-antigravity zero toolUse: keeps its own message count and does not roll gen into the next call.
    entry("o1", "u1", { role: "assistant", provider: "openai-compat", model: "local", stopReason: "toolUse", timestamp: start + 500, usage: zeroUsage }),
    entry("o2", "o1", { role: "assistant", provider: "openai-compat", model: "local", stopReason: "stop", timestamp: start + 600, usage: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0 } }),
    // Antigravity sibling branches under u1 + toolResult passthrough + upward-scaled legacy row + carried steer turn.
    entry("a1", "u1", { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "toolUse", timestamp: start + 1_000, usage: zeroUsage }),
    entry("tr1", "a1", { role: "toolResult", toolCallId: "t1", content: [], timestamp: start + 1_100 }),
    // Sibling branch under u1 (should NOT inherit a1's 4000ms gen); legacy upward-scaled (1234 scaled vs 900 real at $3/M = 0.0027).
    entry("b1", "u1", { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", timestamp: start + 2_000, usage: { input: 1_234, output: 100, cacheRead: 0, cacheWrite: 0, cost: { input: 0.0027, output: 0.0015, cacheRead: 0, cacheWrite: 0, total: 0.0042 } } }),
    // Child of tr1 (DOES inherit a1's 4000ms gen)
    entry("a2", "tr1", { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", timestamp: start + 3_000, usage: { input: 50, output: 500, cacheRead: 0, cacheWrite: 0, billed: { input: 50, output: 500, cacheRead: 0, cacheWrite: 0 }, cost: { total: 0.00765 } } }),
    // Carried steer turn: tokens/cost/messages/TTFT kept, excluded from TPS.
    entry("a3", "a2", { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", timestamp: start + 4_000, usage: { input: 10, output: 41, cacheRead: 0, cacheWrite: 0, billed: { input: 100, output: 41, cacheRead: 0, cacheWrite: 0 }, carried: true, cost: { total: 0.000915 } } }),
    timing("tm1", "a3", [
      { at: start + 500, ttft: 100, gen: 4_000 },
      { at: start + 600, ttft: 100, gen: 1_000 },
      { at: start + 1_000, ttft: 200, gen: 4_000 },
      { at: start + 2_000, ttft: 300, gen: 1_000 },
      { at: start + 3_000, ttft: 200, gen: 1_000 },
      { at: start + 4_000, ttft: 150, gen: 1_000 },
    ]),
  ].join("\n");

  const { rows } = summarizeSessionUsage(text);
  const other = rows.find((r) => r.provider === "openai-compat");
  const agy = rows.find((r) => r.provider === "antigravity");
  assert.equal(other.messages, 2);
  assert.deepEqual(other.timing, { calls: 2, ttftMs: 200, genMs: 1_000, genTokens: 100 });
  assert.equal(agy.messages, 3);
  // b1: 1000ms/100tok, a2: (4000+1000)ms/500tok, a3 (carried): excluded from genMs/genTokens
  assert.deepEqual(agy.timing, { calls: 4, ttftMs: 850, genMs: 6_000, genTokens: 600 });

  const records = buildUsageRecords(
    [{ cwd: "/repo", rows }],
    (_p, m) => (m === "gemini-4-neon" ? { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } : null),
    (cwd) => cwd,
  );
  const agyRec = records.find((r) => r.model === "gemini-4-neon");
  // b1 recovered downward from 1234 -> 900, plus a2 (50) + a3 (100) = 1050.
  assert.equal(agyRec.input, 1_050);
  assert.equal(agyRec.output, 641);
});

test("handles noncanonical role whitespace and custom payloads with nested id/parentId between deferred steps", () => {
  const start = Date.parse("2026-01-03T00:00:00Z");
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const text = [
    header(new Date(start).toISOString()),
    // Noncanonical whitespace around colon in role must still be counted.
    `{"type":"message","id":"m1","parentId":null,"message":{"role" : "assistant","provider":"openai","model":"gpt-5","stopReason":"stop","timestamp":${start + 100},"usage":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.01}}}}`,
    // Deferred antigravity toolUse followed by a custom entry whose data payload has its own nested id/parentId before top-level id/parentId.
    JSON.stringify({ type: "message", id: "a1", parentId: "m1", message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "toolUse", timestamp: start + 1_000, usage: zeroUsage } }),
    JSON.stringify({ type: "custom", customType: "ext:note", data: { id: "nested-id", parentId: "wrong-parent" }, id: "c1", parentId: "a1", timestamp: new Date(start + 1_500).toISOString() }),
    JSON.stringify({ type: "message", id: "a2", parentId: "c1", message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", timestamp: start + 2_000, usage: { input: 50, output: 200, cacheRead: 0, cacheWrite: 0, billed: { input: 50, output: 200, cacheRead: 0, cacheWrite: 0 }, cost: { total: 0.01 } } } }),
    JSON.stringify({ type: "custom", customType: "pi-web:model-timing", id: "tm1", parentId: "a2", data: { v: 1, calls: [{ at: start + 1_000, ttft: 100, gen: 3_000 }, { at: start + 2_000, ttft: 150, gen: 1_000 }] } }),
  ].join("\n");

  const { rows } = summarizeSessionUsage(text);
  const openai = rows.find((r) => r.provider === "openai");
  assert.equal(openai?.messages, 1);
  assert.equal(openai?.output, 20);
  const agy = rows.find((r) => r.provider === "antigravity");
  assert.equal(agy?.messages, 1);
  assert.deepEqual(agy?.timing, { calls: 2, ttftMs: 250, genMs: 4_000, genTokens: 200 });
});

test("streamed file scan splits on LF only, preserving U+2028/U+2029 inside JSON strings and multi-chunk lines", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-usage-lsps-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  delete globalThis.__piUsageCache;
  delete globalThis.__piUsageScanState;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    delete globalThis.__piUsageCache;
    delete globalThis.__piUsageScanState;
    rmSync(root, { recursive: true, force: true });
  });

  const start = Date.parse("2026-01-04T00:00:00Z");
  const big = "x".repeat(70_000);
  const text = [
    header(new Date(start).toISOString()),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-5",
        content: [{ type: "text", text: `before\u2028middle\u2029${big}after` }],
        timestamp: start + 1_000,
        usage: { input: 30, output: 70, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
      },
    }),
  ].join("\n");

  const dir = join(root, "sessions", "p");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.jsonl"), text);

  const { cachedSessionUsage, startUsageScan } = await jiti.import("./usage-stats.ts");
  await startUsageScan().promise;
  assert.deepEqual(cachedSessionUsage(), [summarizeSessionUsage(text)]);
});
