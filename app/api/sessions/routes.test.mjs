import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { appendFile, mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { makeJiti, makeTempDir, writeJsonl, jsonReq, readJson } from "../../../lib/__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { GET: detail, PATCH, DELETE: singleDelete } = await jiti.import("./[id]/route.ts");
const { GET: context } = await jiti.import("./[id]/context/route.ts");
const { GET: state } = await jiti.import("./[id]/state/route.ts");
const { GET: download } = await jiti.import("./[id]/export/route.ts");
const { cacheSessionPath, invalidateSessionPathCache, invalidateSessionListCache } = await jiti.import("@/lib/session-reader");

const { GET, PATCH: bulkPatch, DELETE } = await jiti.import("./route.ts");
const { AgentSessionWrapper } = await jiti.import("@/lib/rpc-manager.ts");
const { GET: events } = await jiti.import("../agent/[id]/events/route.ts");
const { updateSidebarState, readSidebarState, getSidebarStatePath } = await jiti.import("@/lib/sidebar-state.ts");
const { readSessionFileRecord } = await jiti.import("@/lib/session-delete.ts");
const { listSessionFamilies, isFamilyArchived } = await jiti.import("@/lib/session-family.ts");
const { IMAGE_RESULT_TYPE } = await jiti.import("@/lib/image-generation.ts");

function makeSessionAgentDir(t, ids = []) {
  const dir = makeTempDir(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  const registry = [globalThis.__piSessions, globalThis.__piStartLocks];
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__piSessions = new Map();
  globalThis.__piStartLocks = new Map();
  invalidateSessionListCache();
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    [globalThis.__piSessions, globalThis.__piStartLocks] = registry;
    for (const id of ids) invalidateSessionPathCache(id);
    invalidateSessionListCache();
  });
  return dir;
}
const params = (id) => ({ params: Promise.resolve({ id }) });
function transcript(t, id, count, fn, alternating = false, firstPadding = "") {
  const cwd = makeSessionAgentDir(t, [id]);
  const timestamp = new Date(1000).toISOString();
  const entries = Array.from({ length: count }, (_, i) => ({
    type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, message: alternating && i % 2 ? { role: "assistant", content: [{ type: "text", text: `message ${i}` }], timestamp: i } : { role: "user", content: `message ${i}${i ? "" : firstPadding}`, timestamp: i },
  }));
  cacheSessionPath(id, writeJsonl(join(cwd, "sessions", id + ".jsonl"), [{ type: "session", version: 3, id, cwd, timestamp }, ...entries]));
  return fn((route, suffix = "") => route(jsonReq(`/api/sessions/${id}${suffix}`, "GET"), params(id)));
}

test("detail bounds the tail but keeps full stats, and idle state has no state property", (t) => transcript(t, "tail-test", 1200, async (get) => {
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

test("detail sends the first prompt as a title, and tail=1 one message", (t) => transcript(t, "title-test", 30, async (get) => {
  const [, data] = await readJson(await get(detail, "?tail=1&deferThinking=1&deferMedia=1"));
  assert.equal(data.info.firstMessage, "message 0".padEnd(500, "x"));
  assert.equal(data.context.messages.length, 1);
}, false, "x".repeat(50_000)));

test("context pages before the boundary without repeating it and stops at the root", (t) => transcript(t, "context-test", 100, async (get) => {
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

test("Markdown export downloads only the requested branch", (t) => transcript(t, "export-test", 3, async (get) => {
  const res = await get(download, "/export?format=md&inline=1&leafId=e1&tz=0");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(res.headers.get("content-disposition"), /^attachment;/);
  assert.match(res.headers.get("cache-control"), /no-transform/);
  const body = await res.text();
  assert.match(body, /message 1/);
  assert.doesNotMatch(body, /message 2/);
}, true));

test("Markdown export refuses an empty transcript", (t) => transcript(t, "export-empty", 0, async (get) => {
  assert.deepEqual(await readJson(await get(download, "/export?format=md")), [422, { error: "empty" }]);
}));

const rename = (id, name) => PATCH(jsonReq(`/api/sessions/${id}`, "PATCH", { name }), { params: Promise.resolve({ id }) });
function liveTranscript(t) {
  const ids = [], dir = makeSessionAgentDir(t, ids);
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 });
  const id = manager.getSessionId();
  ids.push(id);
  cacheSessionPath(id, manager.getSessionFile());
  return { dir, manager, id };
}

test("PATCH renames the live leaf and emits to extensions even while session_start is waiting", { timeout: 5_000 }, async (t) => {
  const { manager, id, dir } = liveTranscript(t);
  const names = [];
  let finishBinding;
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [(pi) => {
        pi.on("session_start", () => new Promise((resolve) => { finishBinding = resolve; }));
        pi.on("session_info_changed", (event) => { names.push(event.name); });
      }],
    },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => { finishBinding?.(); wrapper.destroy(); });
  wrapper.start();
  wrapper.beginExtensionBinding();
  globalThis.__piSessions.set(id, wrapper);
  // The real start lock stays pending until the unanswered session_start finishes.
  globalThis.__piStartLocks.set(id, new Promise(() => {}));
  const leaf = manager.getLeafId();
  assert.equal((await rename(id, "  Live title  ")).status, 200);
  assert.equal(manager.getSessionName(), "Live title");
  assert.equal(manager.getEntries().at(-1).parentId, leaf);
  const renameId = manager.getLeafId();
  manager.appendMessage({ role: "user", content: "continue", timestamp: 3 });
  assert.equal(manager.getEntries().at(-1).parentId, renameId);
  assert.equal((await rename(id, "  ")).status, 200);
  assert.equal(manager.getSessionName(), undefined);
  assert.deepEqual(names, ["Live title", undefined]);
});

test("PATCH waits for wrapper registration, not extension readiness", { timeout: 5_000 }, async (t) => {
  const { manager, id } = liveTranscript(t);
  let registered;
  const starting = new Promise(() => {});
  starting.registered = new Promise((resolve) => { registered = resolve; });
  globalThis.__piStartLocks.set(id, starting);
  let done = false;
  const pending = rename(id, "Starting").then((response) => { done = true; return response; });
  await turn();
  assert.equal(done, false);
  const names = [];
  globalThis.__piSessions.set(id, { isAlive: () => true, inner: { setSessionName: (name) => names.push(name) } });
  registered();
  assert.equal((await pending).status, 200);
  assert.deepEqual(names, ["Starting"]);
  assert.equal(manager.getSessionName(), undefined, "no independent file append");
});

test("PATCH waits for closing disposal before disk writes, and idle titles can be cleared", async (t) => {
  const { manager, id } = liveTranscript(t);
  let dispose;
  globalThis.__piSessions.set(id, {
    isAlive: () => false,
    waitUntilDisposed: () => new Promise((resolve) => { dispose = () => resolve(true); }),
  });
  const pending = rename(id, "Closed title");
  await turn();
  assert.equal(SessionManager.open(manager.getSessionFile()).getSessionName(), undefined);
  globalThis.__piSessions.delete(id);
  dispose();
  assert.equal((await pending).status, 200);
  assert.equal(SessionManager.open(manager.getSessionFile()).getSessionName(), "Closed title");
  assert.equal((await rename(id, "")).status, 200);
  assert.equal(SessionManager.open(manager.getSessionFile()).getSessionName(), undefined);
});

const bulk = (ids) => DELETE(jsonReq("/api/sessions", "DELETE", { ids }));

async function deletionFixture(t) {
  const ids = [], dir = makeSessionAgentDir(t, ids);
  const sessionsDir = join(dir, "sessions", "fixture");
  await mkdir(sessionsDir, { recursive: true });
  return {
    dir,
    async session(id, parentSession, subagent = false, directory = sessionsDir) {
      const path = join(directory, `${id}.jsonl`);
      const header = { type: "session", version: 3, id, cwd: directory, timestamp: "2026-01-01T00:00:00.000Z", ...(parentSession ? { parentSession } : {}) };
      const entries = [header];
      if (subagent) entries.push({ type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: header.timestamp,
        data: { version: 1, parentSessionId: "root", parentSessionPath: parentSession, profile: "Explore", description: "Preserve this transcript" } });
      entries.push({ type: "message", id: "user", parentId: null, timestamp: header.timestamp, message: { role: "user", content: `keep ${id}` } });
      writeJsonl(path, entries);
      cacheSessionPath(id, path);
      ids.push(id);
      return path;
    },
  };
}

test("bulk delete validates every id and the cap before touching any session", async (t) => {
  const f = await deletionFixture(t);
  const path = await f.session("safe");
  const original = await readFile(path, "utf8");
  for (const ids of [undefined, [], "safe", [null], [1], ["safe", "../escape"], ["/tmp/a"], ["__proto__"], ["x".repeat(257)], Array(501).fill("safe")]) {
    assert.equal((await bulk(ids)).status, 400, JSON.stringify(ids));
    assert.equal(await readFile(path, "utf8"), original);
  }
  assert.equal((await DELETE(new Request("http://localhost/api/sessions", { method: "DELETE", body: "{bad" }))).status, 400);
  const result = await (await bulk(Array(500).fill("safe"))).json();
  assert.equal(result.results.length, 1, "deduplicates after bounding the input");
  assert.equal(result.results[0].ok, true);
});

test("bulk delete refuses running and busy sessions but reports independent successes", async (t) => {
  const f = await deletionFixture(t);
  const runningPath = await f.session("running");
  const busyPath = await f.session("busy");
  const idlePath = await f.session("idle");
  globalThis.__piSessions.set("running", { isRunning: () => true });
  globalThis.__piSessions.set("busy", { isRunning: () => false, isBusyForFileMutation: () => true });
  const response = await bulk(["running", "idle", "missing", "busy"]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results.map(({ id, ok, status }) => ({ id, ok, status })), [
    { id: "running", ok: false, status: 409 }, { id: "idle", ok: true, status: 200 },
    { id: "missing", ok: false, status: 404 }, { id: "busy", ok: false, status: 409 },
  ]);
  assert.match(await readFile(runningPath, "utf8"), /keep running/);
  assert.match(await readFile(busyPath, "utf8"), /keep busy/);
  await assert.rejects(readFile(idlePath), { code: "ENOENT" });
});

test("single and bulk root deletion cascade subagent families, reparent forks, and clean sidebar ids", async (t) => {
  for (const mode of ["single", "bulk"]) await t.test(mode, async (t) => {
    const f = await deletionFixture(t);
    const root = await f.session("root");
    const fork = await f.session("fork", root);
    const child = await f.session("child", root, true);
    const nested = await f.session("nested", child, true);
    const childFork = await f.session("child-fork", child);
    const other = await f.session("other");
    await updateSidebarState(["root", "child", "other"], { pinned: true });
    await updateSidebarState(["root"], { archived: true });
    const otherBytes = await readFile(other, "utf8");
    const result = mode === "bulk" ? (await (await bulk(["root"])).json()).results[0]
      : await (await singleDelete(new Request("http://localhost/api/sessions/root", { method: "DELETE" }),
        { params: Promise.resolve({ id: "root" }) })).json();
    assert.equal(result.ok, true);
    assert.deepEqual(new Set(result.deletedSessionIds), new Set(["root", "child", "nested", "child-fork"]));
    for (const path of [root, child, nested, childFork]) await assert.rejects(readFile(path), { code: "ENOENT" });
    const stream = (id) => events(new Request(`http://localhost/api/agent/${id}/events`), { params: Promise.resolve({ id }) });
    for (const id of ["root", "nested"]) {
      assert.equal(await (await stream(id)).text(), `data: ${JSON.stringify({ type: "session_ended", sessionId: id, deleted: true })}\n\n`);
    }
    assert.equal((await stream("not-written-yet")).status, 404);
    assert.equal(JSON.parse((await readFile(fork, "utf8")).split("\n")[0]).parentSession, undefined);
    assert.equal(await readFile(other, "utf8"), otherBytes);
    assert.deepEqual(readSidebarState().archived, {});
    assert.deepEqual(readSidebarState().pinned, ["other"]);
  });
});

test("deleting an intermediate selected fork reparents its children to the surviving ancestor", async (t) => {
  const f = await deletionFixture(t);
  const root = await f.session("root");
  const fork = await f.session("fork", root);
  const child = await f.session("child", fork, true);
  const { results } = await (await bulk(["fork"])).json();
  assert.equal(results[0].ok, true);
  const record = readSessionFileRecord(child);
  assert.equal(record.parentPath, root);
  const meta = record.entries.find((entry) => entry.customType === "pi-web:subagent");
  assert.equal(meta.data.parentSessionId, "root");
  assert.equal(meta.data.parentSessionPath, root);
});

test("a running child blocks a parent's reparenting plan without changing either file", async (t) => {
  const f = await deletionFixture(t);
  const root = await f.session("root");
  const fork = await f.session("fork", root);
  const original = await readFile(fork, "utf8");
  globalThis.__piSessions.set("fork", { isBusyForFileMutation: () => true });
  const { results } = await (await bulk(["root"])).json();
  assert.equal(results[0].status, 409);
  assert.equal(await readFile(fork, "utf8"), original);
  assert.match(await readFile(root, "utf8"), /keep root/);
});

test("stale id-to-path mappings are refused before rewriting the wrong transcript", async (t) => {
  const f = await deletionFixture(t);
  const path = await f.session("safe");
  const original = await readFile(path, "utf8");
  cacheSessionPath("wrong-id", path);
  t.after(() => invalidateSessionPathCache("wrong-id"));
  const { results } = await (await bulk(["wrong-id"])).json();
  assert.equal(results[0].status, 409);
  assert.equal(await readFile(path, "utf8"), original);
});

test("selected ancestors can be deleted in either order without deleting an unselected descendant", async (t) => {
  for (const ids of [["root", "fork"], ["fork", "root"]]) await t.test(ids.join(","), async (t) => {
    const f = await deletionFixture(t);
    const root = await f.session("root");
    const fork = await f.session("fork", root);
    const child = await f.session("child", fork);
    const { results } = await (await bulk(ids)).json();
    assert.deepEqual(results.map((result) => result.ok), [true, true]);
    assert.equal(JSON.parse((await readFile(child, "utf8")).split("\n")[0]).parentSession, undefined);
    assert.match(await readFile(child, "utf8"), /keep child/);
  });
});

test("bulk delete bounds actual JSON bytes before parsing, with and without Content-Length", async (t) => {
  const f = await deletionFixture(t);
  const path = await f.session("safe");
  const original = await readFile(path, "utf8");
  const body = JSON.stringify({ ids: ["safe"] });
  const declared = new Request("http://localhost/api/sessions", { method: "DELETE", headers: { "content-length": "65537" }, body });
  assert.equal((await DELETE(declared)).status, 413);
  for (const headers of [{}, { "content-length": "1" }]) {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
      cancel() { cancelled = true; },
    });
    const request = new Request("http://localhost/api/sessions", { method: "DELETE", headers, body: stream, duplex: "half" });
    assert.equal((await DELETE(request)).status, 413);
    assert.equal(cancelled, true);
    assert.equal(await readFile(path, "utf8"), original);
  }
  const exactLimit = body.padEnd(64 * 1024, " ");
  const response = await DELETE(new Request("http://localhost/api/sessions", { method: "DELETE", body: exactLimit }));
  assert.equal((await response.json()).results[0].ok, true);
});

test("cached and runtime paths cannot escape through symlinked directories or nonregular files", async (t) => {
  const f = await deletionFixture(t);
  const outside = join(f.dir, "outside");
  const path = await f.session("outside", undefined, false, outside);
  const original = await readFile(path, "utf8");
  const linked = join(f.dir, "sessions", "linked");
  await symlink(outside, linked, "dir");
  cacheSessionPath("outside", join(linked, "outside.jsonl"));
  assert.equal((await (await bulk(["outside"])).json()).results[0].status, 403);
  assert.equal(await readFile(path, "utf8"), original);
  invalidateSessionPathCache("outside");
  globalThis.__piSessions.set("runtime", { sessionFile: path, isRunning: () => false, shutdown: async () => assert.fail("outside runtime must not be shut down") });
  assert.equal((await (await bulk(["runtime"])).json()).results[0].status, 403);
  assert.equal(await readFile(path, "utf8"), original);
  invalidateSessionPathCache("runtime");
  const directory = join(f.dir, "sessions", "directory.jsonl");
  await mkdir(directory);
  cacheSessionPath("directory", directory);
  t.after(() => invalidateSessionPathCache("directory"));
  assert.equal((await (await bulk(["directory"])).json()).results[0].status, 403);
  const wrongSuffix = join(f.dir, "sessions", "not-jsonl.txt");
  await writeFile(wrongSuffix, original);
  cacheSessionPath("wrong-suffix", wrongSuffix);
  t.after(() => invalidateSessionPathCache("wrong-suffix"));
  assert.equal((await (await bulk(["wrong-suffix"])).json()).results[0].status, 403);
});

test("per-id header scans never read unrelated transcript bodies", async (t) => {
  const f = await deletionFixture(t);
  const targets = [];
  for (let i = 0; i < 6; i++) targets.push(await f.session(`target-${i}`));
  const unrelated = await f.session("unrelated");
  await writeFile(unrelated, (await readFile(unrelated, "utf8")) + "x".repeat(1024 * 1024));
  const originalRead = fs.readFileSync;
  const originalList = fs.readdirSync;
  const bodiesRead = [];
  let directoryScans = 0;
  t.mock.method(fs, "readFileSync", function (path, ...args) {
    if (typeof path === "string" && path.endsWith(".jsonl")) bodiesRead.push(path);
    return originalRead.call(this, path, ...args);
  });
  t.mock.method(fs, "readdirSync", function (path, ...args) {
    if (String(path) === join(f.dir, "sessions", "fixture")) directoryScans++;
    return originalList.call(this, path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  // jiti snapshots builtin imports, so compile the profiled route after installing the spies.
  const profiled = await makeJiti(import.meta.url, { moduleCache: false }).import("./route.ts");
  const response = await profiled.DELETE(jsonReq("/api/sessions", "DELETE", { ids: targets.map((_, i) => `target-${i}`),
  }));
  const { results } = await response.json();
  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  assert.equal(directoryScans, targets.length);
  assert.equal(bodiesRead.includes(unrelated), false);
  assert.ok(targets.every((path) => bodiesRead.includes(path)), "affected files are read for consistency and usage accounting");
});

test("affected children outside the real sessions root are refused before any mutation", async (t) => {
  const f = await deletionFixture(t);
  const root = await f.session("root");
  const outside = await f.session("child", root, true, join(f.dir, "outside"));
  const original = await readFile(outside, "utf8");
  await symlink(outside, join(f.dir, "sessions", "fixture", "child.jsonl"));
  const { results } = await (await bulk(["root"])).json();
  assert.equal(results[0].status, 403);
  assert.equal(await readFile(outside, "utf8"), original);
  assert.match(await readFile(root, "utf8"), /keep root/);
});

test("pre-commit verification refuses changes to any affected file without rewriting forks", async (t) => {
  for (const changed of ["root", "child", "fork"]) await t.test(changed, async (t) => {
    const f = await deletionFixture(t);
    const root = await f.session("root");
    const child = await f.session("child", root, true);
    const fork = await f.session("fork", root);
    const paths = { root, child, fork };
    const original = await readFile(paths[changed], "utf8");
    globalThis.__piSessions.set("root", { isBusyForFileMutation: () => false,
      shutdown: async () => writeFile(paths[changed], original.replace(`keep ${changed}`, "changed!!")) });
    const { results } = await (await bulk(["root"])).json();
    assert.equal(results[0].status, 409);
    assert.match(await readFile(paths[changed], "utf8"), /changed!!/);
    assert.equal(JSON.parse((await readFile(fork, "utf8")).split("\n")[0]).parentSession, root);
    for (const path of [root, child]) assert.ok(await readFile(path, "utf8"));
  });
});

test("sidebar cleanup failure reports committed ids with a warning and preserves corrupt state", async (t) => {
  const f = await deletionFixture(t);
  const root = await f.session("root");
  const path = getSidebarStatePath();
  await mkdir(join(f.dir, "pi-web"), { recursive: true });
  await writeFile(path, "{broken");
  const { results } = await (await bulk(["root"])).json();
  assert.equal(results[0].ok, true);
  assert.deepEqual(results[0].deletedSessionIds, ["root"]);
  assert.match(results[0].warning, /Corrupt sidebar state/);
  assert.equal(await readFile(path, "utf8"), "{broken");
  await assert.rejects(readFile(root), { code: "ENOENT" });
});

const patch = (body) => bulkPatch(jsonReq("/api/sessions", "PATCH", body));
const list = async () => (await GET(jsonReq("/api/sessions", "GET"))).json();

test("project ordering PATCH validates relative operations and refreshes other browsers without rewriting sessions", async (t) => {
  const agentDir = makeSessionAgentDir(t);
  const initial = await list();
  const path = join(agentDir, "pi-web", "sidebar-state.json");
  for (const body of [
    { projectOrder: ["a"] }, { addProjects: [] }, { addProjects: [null] }, { addProjects: [""] },
    { addProjects: ["__proto__"] }, { addProjects: ["x".repeat(4097)] }, { addProjects: Array(501).fill("a") },
    { move: "a" }, { move: "a", before: "a" }, { move: "a", after: "a" },
    { move: "a", before: "b", after: "c" }, { move: null, before: "b" },
    { before: "b" }, { move: "a", before: 1 }, { move: "a", after: "b", addProjects: "c" },
    { addProjects: ["a"], archived: true, ids: ["root"] }, { move: "a", before: "b", unexpected: true },
  ]) assert.equal((await patch(body)).status, 400, JSON.stringify(body));
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal((await patch({ addProjects: ["a", "hidden", "b", "c", "d", "a"] })).status, 200);
  const saved = await list();
  assert.deepEqual(saved.projectOrder, ["a", "hidden", "b", "c", "d"]);
  assert.ok(saved.sessionListVersion > initial.sessionListVersion);
  const bytes = await readFile(path, "utf8");
  assert.equal((await patch({ addProjects: ["d", "a"] })).status, 200);
  assert.equal(await readFile(path, "utf8"), bytes);
  assert.equal((await list()).sessionListVersion, saved.sessionListVersion, "idempotent add must not invalidate every poll");
  assert.equal((await patch({ move: "d", before: "b" })).status, 200);
  assert.equal((await patch({ move: "c", before: "a" })).status, 200);
  const refreshed = await list();
  assert.deepEqual(refreshed.projectOrder, ["c", "a", "hidden", "d", "b"]);
  assert.ok(refreshed.sessionListVersion > saved.sessionListVersion);
  assert.equal((await patch({ move: "new1", after: "new2", addProjects: ["new1", "new2"] })).status, 200);
  assert.deepEqual((await list()).projectOrder, ["new2", "new1", ...refreshed.projectOrder]);
  // Both caps still allow requests; unsaved keys remain ahead without evicting hidden slots.
  assert.equal((await patch({ addProjects: Array.from({ length: 500 }, (_, i) => `large-${i}-` + "中".repeat(4000)) })).status, 200);
  const cappedBytes = await readFile(path, "utf8");
  const order = JSON.parse(cappedBytes).projectOrder;
  assert.ok(Buffer.byteLength(JSON.stringify(order)) <= 256 * 1024);
  assert.ok(order.includes("hidden"));
  await writeFile(path, "{corrupt");
  assert.equal((await patch({ move: "a", after: "b" })).status, 500);
  assert.equal(await readFile(path, "utf8"), "{corrupt");
});

test("project display name PATCH validates, stores in the sidebar file, reports full stores with 409, and GET carries the names", async (t) => {
  const agentDir = makeSessionAgentDir(t);
  for (const body of [
    { projectKey: "/work/a" }, { projectKey: "/work/a", name: 5 }, { projectKey: "/work/a", name: "two\nlines" },
    { projectKey: "/work/a", name: "x".repeat(81) }, { projectKey: "__proto__", name: "x" },
    { projectKey: "/work/a", name: "x", archived: true },
  ]) assert.equal((await patch(body)).status, 400, JSON.stringify(body));
  assert.equal((await patch({ projectKey: "/work/a", name: "  Alpha  " })).status, 200);
  assert.deepEqual((await list()).projectNames, { "/work/a": "Alpha" });
  assert.equal((await patch({ projectKey: "/work/a", name: "" })).status, 200);
  assert.deepEqual((await list()).projectNames, {});

  const path = join(agentDir, "pi-web", "sidebar-state.json");
  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, pinned: [], archived: {}, projectNames: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/p/${i}`, "n"])) }));
  assert.equal((await patch({ projectKey: "/work/new", name: "New" })).status, 409);
  assert.equal(Object.keys((await list()).projectNames).length, 1000);
});

test("project pin PATCH validates, reports full stores with 409, and GET carries the pins", async (t) => {
  const agentDir = makeSessionAgentDir(t);
  assert.deepEqual((await list()).pinnedProjects, []);
  for (const body of [
    { projectKey: "/work/a", pinned: "yes" }, { projectKey: "__proto__", pinned: true },
    { projectKey: "/work/a", pinned: true, name: "x" }, { projectKey: "/work/a", pinned: null },
  ]) assert.equal((await patch(body)).status, 400, JSON.stringify(body));
  const before = await list();
  assert.equal((await patch({ projectKey: "/work/a", pinned: true })).status, 200);
  const pinned = await list();
  assert.deepEqual(pinned.pinnedProjects, ["/work/a"]);
  assert.ok(pinned.sessionListVersion > before.sessionListVersion);
  assert.equal((await patch({ projectKey: "/work/a", pinned: false })).status, 200);
  assert.deepEqual((await list()).pinnedProjects, []);
  const path = join(agentDir, "pi-web", "sidebar-state.json");
  await writeFile(path, JSON.stringify({ version: 1, pinned: [], archived: {}, pinnedProjects: Array.from({ length: 1000 }, (_, i) => `/p/${i}`) }));
  assert.equal((await patch({ projectKey: "/work/new", pinned: true })).status, 409);
});

test("sidebar PATCH normalizes to family roots, syncs via list versions, never writes JSONL, and scanner activity restores archives", async (t) => {
  const agentDir = makeSessionAgentDir(t, ["sidebar-root", "sidebar-child", "sidebar-other"]);
  const dir = join(agentDir, "sessions", "fixture");
  await mkdir(dir, { recursive: true });
  const rootPath = join(dir, "root.jsonl");
  const childPath = join(dir, "child.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const header = (id, parentSession) => ({ type: "session", version: 3, id, cwd: agentDir, timestamp, ...(parentSession ? { parentSession } : {}) });
  const metadata = { type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
    data: { version: 1, parentSessionId: "sidebar-root", parentSessionPath: rootPath, profile: "Explore", description: "Child" } };
  const rootBytes = JSON.stringify(header("sidebar-root")) + "\n";
  const childBytes = [header("sidebar-child", rootPath), metadata].map(JSON.stringify).join("\n") + "\n";
  await writeFile(rootPath, rootBytes);
  await writeFile(childPath, childBytes);
  const list = async (force = false) => {
    const response = await GET(new Request(`http://localhost/api/sessions${force ? "?force=1" : ""}`));
    assert.equal(response.status, 200);
    return response.json();
  };
  const patch = (id, body) => PATCH(jsonReq(`/api/sessions/${id}`, "PATCH", body), { params: Promise.resolve({ id }) });
  const initial = await list(true);
  assert.equal((await patch("sidebar-child", { pinned: true })).status, 200);
  let data = await list();
  assert.deepEqual(data.pinnedSessionIds, ["sidebar-root"]);
  assert.ok(data.sessionListVersion > initial.sessionListVersion);
  assert.equal((await patch("sidebar-child", { archived: true })).status, 200);
  data = await list();
  assert.deepEqual(data.pinnedSessionIds, []);
  assert.ok(data.archivedSessionIds["sidebar-root"]);
  assert.equal(isFamilyArchived(listSessionFamilies(data.sessions)[0], data.archivedSessionIds, new Set()), true);
  assert.equal(await readFile(rootPath, "utf8"), rootBytes);
  assert.equal(await readFile(childPath, "utf8"), childBytes);
  // File metadata and session-info entries are not message activity.
  await utimes(rootPath, new Date("2099-01-01"), new Date("2099-01-01"));
  data = await list(true);
  assert.equal(isFamilyArchived(listSessionFamilies(data.sessions)[0], data.archivedSessionIds, new Set()), true);
  // An external CLI append of a generated-image message counts too.
  const imageTimestamp = new Date(Date.parse(data.archivedSessionIds["sidebar-root"]) + 1000).toISOString();
  await appendFile(rootPath, JSON.stringify({ type: "custom_message", customType: IMAGE_RESULT_TYPE, timestamp: imageTimestamp, details: { prompt: "Generated image" } }) + "\n");
  data = await list(true);
  assert.equal(isFamilyArchived(listSessionFamilies(data.sessions)[0], data.archivedSessionIds, new Set()), false);
  assert.equal((await patch("sidebar-root", { pinned: true })).status, 200);
  data = await list();
  assert.deepEqual(data.archivedSessionIds, {});
  assert.equal((await patch("sidebar-root", { pinned: true, archived: true })).status, 400);
  assert.equal((await patch("sidebar-root", { archived: "yes" })).status, 400);
  // A running child prevents the family's archive even when the root is idle.
  globalThis.__piSessions = new Map([["sidebar-child", { isAlive: () => false, isRunning: () => true }]]);
  assert.equal((await patch("sidebar-root", { archived: true })).status, 409);
  globalThis.__piSessions = new Map();

  await t.test("collection archive validates the 500-id cap and writes all resolved families once, or none on conflict", async () => {
    const otherPath = join(dir, "other.jsonl");
    const otherBytes = JSON.stringify(header("sidebar-other")) + "\n";
    await writeFile(otherPath, otherBytes);
    data = await list(true);
    const rootBeforeBulk = await readFile(rootPath, "utf8");
    const bulk = (body) => bulkPatch(jsonReq("/api/sessions", "PATCH", body));
    for (const body of [null, [], {}, { ids: [], archived: true }, { ids: ["sidebar-root"], archived: "yes" },
      { ids: [null], archived: true }, { ids: ["../escape"], archived: true },
      { ids: Array(501).fill("sidebar-root"), archived: true }]) {
      assert.equal((await bulk(body)).status, 400);
    }
    assert.equal((await bulkPatch(new Request("http://localhost/api/sessions", { method: "PATCH", body: "{broken" }))).status, 400);
    assert.equal((await bulk({ ids: ["sidebar-other", "missing"], archived: true })).status, 404);
    assert.deepEqual((await list()).archivedSessionIds, {});
    globalThis.__piSessions = new Map([["sidebar-child", { isAlive: () => false, isRunning: () => true }]]);
    assert.equal((await bulk({ ids: ["sidebar-other", "sidebar-root"], archived: true })).status, 409);
    globalThis.__piSessions = new Map();
    assert.deepEqual((await list()).archivedSessionIds, {}, "conflict must not partially archive the idle family");
    const beforeBulk = await list();
    assert.equal((await bulk({ ids: ["sidebar-other", "sidebar-child", "sidebar-root", "sidebar-child"], archived: true })).status, 200);
    data = await list();
    assert.deepEqual(new Set(Object.keys(data.archivedSessionIds)), new Set(["sidebar-root", "sidebar-other"]));
    assert.equal(data.archivedSessionIds["sidebar-root"], data.archivedSessionIds["sidebar-other"], "one write uses one archive timestamp");
    assert.deepEqual(data.pinnedSessionIds, []);
    assert.ok(data.sessionListVersion > beforeBulk.sessionListVersion);
    // Exactly the cap is accepted, even with repeated ids; root normalization remains idempotent.
    assert.equal((await bulk({ ids: Array(500).fill("sidebar-root"), archived: false })).status, 200);
    assert.deepEqual(Object.keys((await list()).archivedSessionIds), ["sidebar-other"]);
    assert.equal((await bulk({ ids: ["sidebar-other"], archived: false })).status, 200);
    assert.deepEqual((await list()).archivedSessionIds, {});
    assert.equal(await readFile(rootPath, "utf8"), rootBeforeBulk);
    assert.equal(await readFile(childPath, "utf8"), childBytes);
    assert.equal(await readFile(otherPath, "utf8"), otherBytes);
  });
});

test("folder group PATCH validates paths, reports full stores with 409, and GET carries sidebarFolderGroups", async (t) => {
  const agentDir = makeSessionAgentDir(t);
  const initial = await list();
  assert.deepEqual(initial.sidebarFolderGroups, []);

  const root = join(agentDir, "runs", "batch-a");
  for (const body of [
    { folderGroupRoot: root },
    { folderGroupRoot: root, grouped: "yes" },
    { folderGroupRoot: "relative/dir", grouped: true },
    { folderGroupRoot: "/", grouped: true },
    { folderGroupRoot: root, grouped: true, extra: 1 },
  ]) assert.equal((await patch(body)).status, 400, JSON.stringify(body));

  assert.equal((await patch({ folderGroupRoot: join(root, "."), grouped: true })).status, 200);
  const added = await list();
  assert.deepEqual(added.sidebarFolderGroups.map((group) => group.root), [root]);
  assert.ok(added.sessionListVersion > initial.sessionListVersion);

  assert.equal((await patch({ folderGroupRoot: root, grouped: true })).status, 200);
  assert.equal((await list()).sessionListVersion, added.sessionListVersion, "idempotent add keeps sessionListVersion");

  assert.equal((await patch({ folderGroupRoot: root, grouped: false })).status, 200);
  assert.deepEqual((await list()).sidebarFolderGroups, []);

  const statePath = join(agentDir, "pi-web", "sidebar-state.json");
  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  const capped = Array.from({ length: 64 }, (_, i) => {
    const dir = join(agentDir, `group-${i}`);
    return { root: dir, key: process.platform === "win32" ? dir.toLowerCase() : dir };
  });
  await writeFile(statePath, JSON.stringify({ version: 1, pinned: [], archived: {}, sidebarFolderGroups: capped }));
  assert.equal((await patch({ folderGroupRoot: join(agentDir, "overflow"), grouped: true })).status, 409);
  assert.equal((await list()).sidebarFolderGroups.length, 64);
});
