import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { makeJiti, withAgentDir, writeJsonl, jsonReq, readJson } from "../../../lib/__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { GET: detail } = await jiti.import("./[id]/route.ts");
const { GET: context } = await jiti.import("./[id]/context/route.ts");
const { GET: state } = await jiti.import("./[id]/state/route.ts");
const { GET: download } = await jiti.import("./[id]/export/route.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("@/lib/session-reader");

const fixture = (id, count, fn, alternating = false) => withAgentDir(async (cwd) => {
  const timestamp = new Date(1000).toISOString();
  const entries = Array.from({ length: count }, (_, i) => ({
    type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, message: alternating && i % 2 ? { role: "assistant", content: [{ type: "text", text: `message ${i}` }], timestamp: i } : { role: "user", content: `message ${i}`, timestamp: i },
  }));
  cacheSessionPath(id, writeJsonl(join(cwd, "sessions", id + ".jsonl"), [{ type: "session", version: 3, id, cwd, timestamp }, ...entries]));
  try { await fn((route, suffix = "") => route(jsonReq(`/api/sessions/${id}${suffix}`, "GET"), { params: Promise.resolve({ id }) })); }
  finally { invalidateSessionPathCache(id); }
});

test("detail bounds the tail but keeps full stats, and idle state has no state property", () => fixture("tail-test", 1200, async (get) => {
  for (const [query, size] of [["", 200], ["?tail=bad", 200], ["?tail=50", 50], ["?tail=5000", 1000]]) {
    const [status, data] = await readJson(await get(detail, query));
    assert.equal(status, 200);
    assert.equal(data.context.messages.length, size);
    assert.equal(data.context.entryIds[0], `e${1200 - size}`);
    assert.equal(data.context.entryIds.at(-1), "e1199");
    assert.equal(data.info.messageCount, 1200);
    assert.equal(data.stats.totalMessages, 1200);
  }
  assert.deepEqual(await readJson(await get(state, "/state")), [200, { running: false }]);
}));

test("context pages before the boundary without repeating it and stops at the root", () => fixture("context-test", 100, async (get) => {
  const page = async (query) => {
    const [status, data] = await readJson(await get(context, "/context?" + query));
    assert.equal(status, 200);
    return data.context;
  };
  const first = await page("tail=5");
  assert.deepEqual(first.entryIds, ["e95", "e96", "e97", "e98", "e99"]);
  const previous = await page("tail=5&before=" + first.entryIds[0]);
  assert.deepEqual(previous.entryIds, ["e90", "e91", "e92", "e93", "e94"]);
  const root = await page("tail=50&before=e0");
  assert.deepEqual(root.entryIds, []);
  assert.equal(root.hasMore, false);
}));

test("Markdown export downloads only the requested branch", () => fixture("export-test", 3, async (get) => {
  const res = await get(download, "/export?format=md&inline=1&leafId=e1&tz=0");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(res.headers.get("content-disposition"), /^attachment;/);
  assert.match(res.headers.get("cache-control"), /no-transform/);
  const body = await res.text();
  assert.match(body, /message 1/);
  assert.doesNotMatch(body, /message 2/);
}, true));

test("Markdown export refuses an empty transcript", () => fixture("export-empty", 0, async (get) => {
  assert.deepEqual(await readJson(await get(download, "/export?format=md")), [422, { error: "empty" }]);
}));
