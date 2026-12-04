import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, appendFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, PATCH: bulkPatch } = await jiti.import("./route.ts");
const { PATCH } = await jiti.import("./[id]/route.ts");
const { invalidateSessionListCache, invalidateSessionPathCache } = await jiti.import("../../../lib/session-reader.ts");
const { listSessionFamilies, isFamilyArchived } = await jiti.import("../../../lib/session-family.ts");
const { IMAGE_RESULT_TYPE } = await jiti.import("../../../lib/image-generation.ts");

test("project ordering PATCH validates relative operations and refreshes other browsers without rewriting sessions", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "project-order-api-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piSessions = new Map();
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    invalidateSessionListCache();
    await rm(agentDir, { recursive: true, force: true });
  });
  const patch = (body) => bulkPatch(new Request("http://localhost/api/sessions", { method: "PATCH", body: JSON.stringify(body) }));
  const list = async () => (await GET(new Request("http://localhost/api/sessions"))).json();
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
  const agentDir = await mkdtemp(join(tmpdir(), "project-name-api-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piSessions = new Map();
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    invalidateSessionListCache();
    await rm(agentDir, { recursive: true, force: true });
  });
  const patch = (body) => bulkPatch(new Request("http://localhost/api/sessions", { method: "PATCH", body: JSON.stringify(body) }));
  const list = async () => (await GET(new Request("http://localhost/api/sessions"))).json();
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
  const agentDir = await mkdtemp(join(tmpdir(), "project-pin-api-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piSessions = new Map();
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    invalidateSessionListCache();
    await rm(agentDir, { recursive: true, force: true });
  });
  const patch = (body) => bulkPatch(new Request("http://localhost/api/sessions", { method: "PATCH", body: JSON.stringify(body) }));
  const list = async () => (await GET(new Request("http://localhost/api/sessions"))).json();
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
  const agentDir = await mkdtemp(join(tmpdir(), "sidebar-api-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piSessions = new Map();
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    for (const id of ["sidebar-root", "sidebar-child", "sidebar-other"]) invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(agentDir, { recursive: true, force: true });
  });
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
  const patch = (id, body) => PATCH(new Request(`http://localhost/api/sessions/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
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
    const bulk = (body) => bulkPatch(new Request("http://localhost/api/sessions", { method: "PATCH", body: JSON.stringify(body) }));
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
    const routeSource = await readFile(new URL("./route.ts", import.meta.url), "utf8");
    assert.equal([...routeSource.matchAll(/await updateSidebarState\(/g)].length, 1);
    assert.equal([...routeSource.matchAll(/listSessionFamilies\(sessions\)/g)].length, 1);
  });
});

test("folder group PATCH validates paths, reports full stores with 409, and GET carries sidebarFolderGroups", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "folder-group-api-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piSessions = new Map();
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    invalidateSessionListCache();
    await rm(agentDir, { recursive: true, force: true });
  });
  const patch = (body) => bulkPatch(new Request("http://localhost/api/sessions", { method: "PATCH", body: JSON.stringify(body) }));
  const list = async () => (await GET(new Request("http://localhost/api/sessions"))).json();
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
