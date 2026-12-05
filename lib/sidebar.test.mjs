import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// === sidebar-folder-groups.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { groupSidebarProjects, folderGroupRowKey, folderGroupDisplayLabels } = await jiti.import("./sidebar-folder-groups.ts");
const { normalizeFolderGroupRoot, folderGroupPathKey } = await jiti.import("./sidebar-folder-group-path.ts");
const { projectIdentityKey } = await jiti.import("./project-identity.ts");

const rule = (root, platform = "linux") => ({ root, key: projectIdentityKey(root, platform) });
const project = (key) => ({ key });

test("explicit folder groups are reversible, pinned projects stay at the top, and group order does not depend on member order", () => {
  const broad = rule("/runs/batch");
  const nested = rule("/runs/batch/special");
  const empty = rule("/runs/empty");
  const inside = project("/runs/batch/one");
  const atRoot = project("/runs/batch");
  const child = project("/runs/batch/special/deep");
  const sibling = project("/runs/batch-other/one");
  const pinned = project("/runs/batch/special/pinned");
  const input = [child, inside, sibling, atRoot, pinned];
  const rules = [broad, empty, nested];
  assert.deepEqual(groupSidebarProjects(input, rules, [pinned.key]), [
    { project: pinned }, { group: broad, projects: [inside, atRoot] },
    { group: nested, projects: [child] }, { project: sibling },
  ]);
  assert.deepEqual(groupSidebarProjects(input, [], []).map((row) => row.project), input);
  assert.notEqual(folderGroupRowKey(broad.key), atRoot.key);
});

test("future projects and normalized Windows drive/UNC identities match by directory segment", () => {
  for (const root of ["D:/Runs/Batch/", "//Server/Share/Runs/Batch/"]) {
    const group = rule(root, "win32");
    const task = project(projectIdentityKey(root.toLowerCase() + "NewTask", "win32"));
    const sibling = project(group.key + "-other");
    assert.deepEqual(groupSidebarProjects([task, sibling], [group], []), [
      { group, projects: [task] }, { project: sibling },
    ]);
  }
});

test("folderGroupDisplayLabels uses basename when unique and adds the shortest distinguishing parent segments on collisions", () => {
  assert.equal(folderGroupDisplayLabels([]).size, 0);
  const unique = rule("/work/batch-a");
  const first = rule("/work/exp-1/runs");
  const second = rule("/work/exp-2/runs");
  const shallow = rule("/eval");
  const nested = rule("/data/eval");
  const deepA = rule("/data/alpha/2026/eval");
  const deepB = rule("/data/beta/2026/eval");
  const labels = folderGroupDisplayLabels([unique, first, second, shallow, nested, deepA, deepB]);
  assert.equal(labels.get(unique.key), "batch-a");
  assert.equal(labels.get(first.key), "exp-1/runs");
  assert.equal(labels.get(second.key), "exp-2/runs");
  assert.equal(labels.get(shallow.key), "eval");
  assert.equal(labels.get(nested.key), "data/eval");
  assert.equal(labels.get(deepA.key), "alpha/2026/eval");
  assert.equal(labels.get(deepB.key), "beta/2026/eval");

  const winC = rule("C:\\Alpha\\Runs", "win32");
  const winD = rule("D:\\Alpha\\Runs", "win32");
  const winLabels = folderGroupDisplayLabels([winC, winD]);
  assert.equal(winLabels.get(winC.key), "C:/Alpha/Runs");
  assert.equal(winLabels.get(winD.key), "D:/Alpha/Runs");

  const uncA = rule("\\\\ServerA\\Share\\Runs", "win32");
  const uncB = rule("\\\\ServerB\\Share\\Runs", "win32");
  const uncLabels = folderGroupDisplayLabels([uncA, uncB]);
  assert.equal(uncLabels.get(uncA.key), "ServerA/Share/Runs");
  assert.equal(uncLabels.get(uncB.key), "ServerB/Share/Runs");
});

test("normalizeFolderGroupRoot and folderGroupPathKey normalize dot segments and reject roots or bare UNC hosts", () => {
  assert.equal(normalizeFolderGroupRoot("/work/a/../batch/.", "linux"), "/work/batch");
  assert.equal(folderGroupPathKey("/work/a/../batch/", "linux"), "/work/batch");
  assert.equal(normalizeFolderGroupRoot("/", "linux"), undefined);
  assert.equal(normalizeFolderGroupRoot("/a/..", "linux"), undefined);
  assert.equal(normalizeFolderGroupRoot("relative/path", "linux"), undefined);

  assert.equal(normalizeFolderGroupRoot("D:/Runs/Batch/.", "win32"), "D:\\Runs\\Batch");
  assert.equal(folderGroupPathKey("D:/Runs/Batch/.", "win32"), "d:\\runs\\batch");
  assert.equal(normalizeFolderGroupRoot("\\\\Server\\Share\\Runs\\.", "win32"), "\\\\Server\\Share\\Runs");
  assert.equal(folderGroupPathKey("\\\\Server\\Share\\Runs\\", "win32"), "\\\\server\\share\\runs");
  for (const invalid of ["C:\\", "C:/", "\\\\server", "\\\\server\\", "\\\\server\\share", "\\\\server\\share\\", "\\relative"]) {
    assert.equal(normalizeFolderGroupRoot(invalid, "win32"), undefined, invalid);
    assert.equal(folderGroupPathKey(invalid, "win32"), undefined, invalid);
  }
});
}

// === sidebar-grouping.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { groupByStatus, groupByTime, orderFamilies, parseSidebarGrouping, parseSidebarOrdering, readAllTargets } = await jiti.import("./sidebar-grouping.ts");
const { hasBlockedSession } = await jiti.import("./session-status.ts");

test("status grouping: blocking before unread, each newest first; running and recent apart", () => {
  const items = [
    { id: "unreadOld", status: "unread", at: 1 },
    { id: "recentOld", status: null, at: 2 },
    { id: "errorOld", status: "error", at: 3 },
    { id: "run", status: "running", at: 4 },
    { id: "unreadNew", status: "unread", at: 5 },
    { id: "waitNew", status: "awaiting", at: 6 },
    { id: "recentNew", status: null, at: 7 },
    { id: "runNew", status: "running", at: 8 },
  ];
  const groups = groupByStatus(items, (item) => item.status, (item) => item.at);
  assert.deepEqual(groups.needsYou.map((item) => item.id), ["waitNew", "errorOld", "unreadNew", "unreadOld"]);
  assert.deepEqual(groups.running.map((item) => item.id), ["runNew", "run"]);
  assert.deepEqual(groups.recent.map((item) => item.id), ["recentNew", "recentOld"]);
});

test("status grouping leaves empty groups empty", () => {
  const groups = groupByStatus([{ status: null, at: 1 }], (item) => item.status, (item) => item.at);
  assert.equal(groups.needsYou.length, 0);
  assert.equal(groups.running.length, 0);
  assert.equal(groups.recent.length, 1);
});

test("the grouping choice defaults to by project", () => {
  assert.equal(parseSidebarGrouping("status"), "status");
  assert.equal(parseSidebarGrouping("project"), "project");
  assert.equal(parseSidebarGrouping("time"), "time");
  assert.equal(parseSidebarGrouping(null), "project");
  assert.equal(parseSidebarGrouping("junk"), "project");
});

test("mark all as read targets unread families and unseen errors, reaching the error's time", () => {
  const family = (id, lastError, subagents = []) => ({ root: { id, lastError }, subagents: subagents.map((sub) => ({ id: sub })), latestModified: "" });
  const families = [
    family("unread"),
    family("subUnread", undefined, ["child"]),
    family("errored", { at: 500, message: "boom" }),
    family("erroredOld", { at: 50, message: "boom" }),
    family("quiet"),
  ];
  const targets = readAllTargets(families, new Set(["unread", "child"]), new Set(["errored", "erroredOld"]), 100);
  assert.deepEqual([...targets], [["unread", 100], ["subUnread", 100], ["errored", 500], ["erroredOld", 100]]);
});

test("the phone menu button marks waiting or errored sessions only", () => {
  const empty = new Set();
  assert.equal(hasBlockedSession({ awaitingInput: empty, error: empty }), false);
  assert.equal(hasBlockedSession({ awaitingInput: new Set(["a"]), error: empty }), true);
  assert.equal(hasBlockedSession({ awaitingInput: empty, error: new Set(["b"]) }), true);
});

test("the ordering choice defaults to last updated", () => {
  assert.equal(parseSidebarOrdering("created"), "created");
  assert.equal(parseSidebarOrdering("status"), "status");
  assert.equal(parseSidebarOrdering(null), "updated");
  assert.equal(parseSidebarOrdering("junk"), "updated");
});

test("ordering: newest first by activity or creation; status ranks needs-you, running, rest", () => {
  const family = (id, created, latestModified) => ({ root: { id, created }, subagents: [], latestModified });
  const families = [
    family("a", "2026-01-01T00:00:00Z", "2026-01-05T00:00:00Z"),
    family("b", "2026-01-03T00:00:00Z", "2026-01-04T00:00:00Z"),
    family("c", "2026-01-02T00:00:00Z", "2026-01-06T00:00:00Z"),
    family("d", "2026-01-04T00:00:00Z", "2026-01-03T00:00:00Z"),
  ];
  const ids = (list) => list.map((item) => item.root.id);
  assert.deepEqual(ids(orderFamilies(families, "updated", null)), ["c", "a", "b", "d"]);
  assert.deepEqual(ids(orderFamilies(families, "created", null)), ["d", "b", "c", "a"]);
  const status = { a: "running", b: "unread", d: "error" };
  assert.deepEqual(ids(orderFamilies(families, "status", (item) => status[item.root.id] ?? null)), ["d", "b", "a", "c"]);
  assert.deepEqual(ids(families), ["a", "b", "c", "d"], "input untouched");
});

test("time grouping buckets by local calendar day and keeps input order", () => {
  const now = new Date(2026, 10, 27, 9, 30);
  const at = (daysAgo, hour = 12) => new Date(2026, 10, 27 - daysAgo, hour).getTime();
  const items = [
    { id: "future", at: at(-1) }, { id: "today", at: at(0, 0) }, { id: "lateYesterday", at: at(1, 23) },
    { id: "week", at: at(6, 0) }, { id: "month", at: at(7) }, { id: "month29", at: at(29, 0) }, { id: "old", at: at(30, 23) },
  ];
  const groups = groupByTime(items, (item) => item.at, now);
  const ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(groups.today), ["future", "today"]);
  assert.deepEqual(ids(groups.yesterday), ["lateYesterday"]);
  assert.deepEqual(ids(groups.week), ["week"]);
  assert.deepEqual(ids(groups.month), ["month", "month29"]);
  assert.deepEqual(ids(groups.older), ["old"]);
});
}

// === sidebar-state.test.mjs ===
{
const { getSidebarStatePath, readSidebarState, updateSidebarState, removeSidebarSessions, updateProjectOrder, updateProjectName, updateProjectPinned, updateSidebarFolderGroup, updateSidebarReadAt, markFailedAgentsSeen } = await createJiti(import.meta.url).import("./sidebar-state.ts");
test("shared reads are monotonic, throttled, completion-aware, locked and removed on delete", async (t) => {
  const path = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await Promise.all([
    updateSidebarReadAt(["a", "b"], now, {}, path),
    updateSidebarState(["pin"], { pinned: true }, path),
  ]);
  assert.deepEqual(readSidebarState(path).readAt, { a: now, b: now });
  assert.deepEqual(readSidebarState(path).pinned, ["pin"]);
  const bytes = readFileSync(path, "utf8");
  now += 1000;
  await updateSidebarReadAt(["a"], now, {}, path);
  assert.equal(readFileSync(path, "utf8"), bytes, "ordinary polls do not write every 2.5s");
  const completed = now;
  now += 100;
  await updateSidebarReadAt(["a"], now, { a: completed }, path);
  assert.equal(readSidebarState(path).readAt.a, now, "seeing a new completion bypasses throttle");
  await updateSidebarReadAt(["a"], now - 500, { a: completed }, path);
  assert.equal(readSidebarState(path).readAt.a, now, "late reads never move backwards");
  await assert.rejects(updateSidebarReadAt(["a"], now + 1, {}, path), /Invalid read time/);
  await assert.rejects(updateSidebarReadAt(["__proto__"], now, {}, path), /Invalid read session/);
  await removeSidebarSessions(["a"], path);
  assert.deepEqual(readSidebarState(path).readAt, { b: now - 1100 });
  writeFileSync(path, "{corrupt");
  await assert.rejects(updateSidebarReadAt(["a"], now, {}, path), /Corrupt/);
  assert.equal(readFileSync(path, "utf8"), "{corrupt");
});

test("seen subagent failures are shared, deduplicated, validated and removed on delete", async (t) => {
  const path = fixture(t);
  assert.equal(await markFailedAgentsSeen(["a", "b", "a"], path), true);
  assert.equal(await markFailedAgentsSeen(["b"], path), false, "nothing new, no write");
  assert.deepEqual(readSidebarState(path).seenFailedAgents, ["a", "b"]);
  await assert.rejects(markFailedAgentsSeen([], path), /Invalid subagent ids/);
  await assert.rejects(markFailedAgentsSeen(["__proto__"], path), /Invalid subagent ids/);
  await removeSidebarSessions(["a"], path);
  assert.deepEqual(readSidebarState(path).seenFailedAgents, ["b"]);
  writeFileSync(path, JSON.stringify({ version: 1, pinned: [], archived: {}, seenFailedAgents: [1] }));
  await assert.rejects(markFailedAgentsSeen(["c"], path), /Corrupt/);
});

test("invalid shared read times refuse writes without discarding sidebar state", async (t) => {
  const path = fixture(t);
  for (const readAt of [null, [], { a: "1" }, { a: -1 }, { __proto__: null, bad: null }]) {
    const bytes = JSON.stringify({ version: 1, pinned: [], archived: {}, readAt });
    writeFileSync(path, bytes);
    await assert.rejects(updateSidebarState(["a"], { pinned: true }, path), /Corrupt/);
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
});

test("project writes share the pin/archive lock, are idempotent, and retain hidden slots", async (t) => {
  const path = fixture(t);
  await updateProjectOrder({ addProjects: ["a", "hidden", "b", "c", "d"] }, path);
  const bytes = readFileSync(path, "utf8");
  assert.equal((await updateProjectOrder({ addProjects: ["c", "a"] }, path)).changed, false);
  assert.equal(readFileSync(path, "utf8"), bytes);
  await Promise.all([
    updateProjectOrder({ move: "d", before: "b" }, path),
    updateProjectOrder({ move: "c", before: "a" }, path),
    updateSidebarState(["root"], { pinned: true }, path),
    updateSidebarState(["other"], { archived: true }, path),
  ]);
  const state = readSidebarState(path);
  assert.deepEqual(state.projectOrder, ["c", "a", "hidden", "d", "b"]);
  assert.deepEqual(state.pinned, ["root"]);
  assert.ok(state.archived.other);
  await assert.rejects(updateProjectOrder({ move: "a", before: "b", after: "c" }, path), /Invalid/);
  await assert.rejects(updateProjectOrder({ addProjects: ["__proto__"] }, path), /Invalid/);
});

test("invalid persisted order refuses all writes instead of discarding pins or oversized state", async (t) => {
  const path = fixture(t);
  for (const projectOrder of [null, ["a", "a"], [""], Array.from({ length: 1001 }, (_, i) => String(i)),
    Array.from({ length: 80 }, (_, i) => `${i}` + "中".repeat(4000))]) {
    const bytes = JSON.stringify({ version: 1, pinned: ["root"], archived: {}, projectOrder });
    writeFileSync(path, bytes);
    await assert.rejects(updateProjectOrder({ addProjects: ["a"] }, path), /Corrupt sidebar state/);
    await assert.rejects(updateSidebarState(["root"], { archived: true }, path), /Corrupt sidebar state/);
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
});

test("project names share the locked file: set, clear, keep pins and order, and refuse writes when full", async (t) => {
  const path = fixture(t);
  await updateSidebarState(["root"], { pinned: true }, path);
  await updateProjectOrder({ addProjects: ["/work/a"] }, path);
  assert.equal(await updateProjectName("/work/a", "Alpha", path), true);
  assert.equal(await updateProjectName("/work/b", "Beta", path), true);
  assert.deepEqual(readSidebarState(path).projectNames, { "/work/a": "Alpha", "/work/b": "Beta" });
  assert.equal(await updateProjectName("/work/a", "", path), true);
  const state = readSidebarState(path);
  assert.deepEqual(state.projectNames, { "/work/b": "Beta" });
  assert.deepEqual(state.pinned, ["root"]);
  assert.deepEqual(state.projectOrder, ["/work/a"]);

  // Full store: a new name is refused and the file keeps its exact bytes.
  const full = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/work/p${i}`, "n"]));
  writeFileSync(path, JSON.stringify({ version: 1, pinned: [], archived: {}, projectNames: full }));
  const bytes = readFileSync(path, "utf8");
  assert.equal(await updateProjectName("/work/new", "New", path), false);
  assert.equal(readFileSync(path, "utf8"), bytes);
  // Renaming an existing key does not need a new slot.
  assert.equal(await updateProjectName("/work/p1", "Renamed", path), true);
  assert.equal(readSidebarState(path).projectNames["/work/p1"], "Renamed");

  await assert.rejects(updateProjectName("__proto__", "x", path), /Invalid project name update/);
  await assert.rejects(updateProjectName("/work/a", " x\ny", path), /Invalid project name update/);
});

test("project pins share the locked file, keep order and names, are idempotent, and refuse writes when full", async (t) => {
  const path = fixture(t);
  await updateProjectOrder({ addProjects: ["/work/a", "/work/b"] }, path);
  await updateProjectName("/work/a", "Alpha", path);
  assert.equal(await updateProjectPinned("/work/b", true, path), true);
  assert.equal(await updateProjectPinned("hidden", true, path), true);
  const bytes = readFileSync(path, "utf8");
  assert.equal(await updateProjectPinned("/work/b", true, path), true);
  assert.equal(readFileSync(path, "utf8"), bytes, "re-pinning writes nothing");
  assert.equal(await updateProjectPinned("/work/b", false, path), true);
  const state = readSidebarState(path);
  assert.deepEqual(state.pinnedProjects, ["hidden"]);
  assert.deepEqual(state.projectOrder, ["/work/a", "/work/b"], "pinning never rewrites the order");
  assert.deepEqual(state.projectNames, { "/work/a": "Alpha" });

  writeFileSync(path, JSON.stringify({ version: 1, pinned: [], archived: {}, pinnedProjects: Array.from({ length: 1000 }, (_, i) => `/p/${i}`) }));
  const full = readFileSync(path, "utf8");
  assert.equal(await updateProjectPinned("/work/new", true, path), false);
  assert.equal(readFileSync(path, "utf8"), full);
  assert.equal(await updateProjectPinned("/p/1", false, path), true);
  await assert.rejects(updateProjectPinned("__proto__", true, path), /Invalid project pin update/);

  for (const pinnedProjects of [null, ["a", "a"], [""], "a"]) {
    const corrupt = JSON.stringify({ version: 1, pinned: [], archived: {}, pinnedProjects });
    writeFileSync(path, corrupt);
    await assert.rejects(updateProjectPinned("b", true, path), /Corrupt sidebar state/);
    assert.equal(readFileSync(path, "utf8"), corrupt);
  }
});

test("folder group rules persist independently of other sidebar state, normalize roots, enforce the cap, and reject corrupt entries", async (t) => {
  const path = fixture(t);
  const base = dirname(path);
  const a = join(base, "batch-a");
  const b = join(base, "batch-b");
  await Promise.all([
    updateSidebarFolderGroup(join(a, "."), true, path),
    updateSidebarFolderGroup(b, true, path),
    updateProjectPinned("original", true, path),
  ]);
  assert.deepEqual(readSidebarState(path).sidebarFolderGroups.map(({ root }) => root).sort(), [a, b].sort());
  const bytes = readFileSync(path, "utf8");
  assert.deepEqual(await updateSidebarFolderGroup(a, true, path), { changed: false, full: false });
  assert.equal(readFileSync(path, "utf8"), bytes);
  await assert.rejects(updateSidebarFolderGroup("relative", true, path), /Invalid folder group/);
  assert.deepEqual(await updateSidebarFolderGroup(a, false, path), { changed: true, full: false });
  assert.deepEqual(readSidebarState(path).sidebarFolderGroups.map(({ root }) => root), [b]);
  assert.deepEqual(readSidebarState(path).pinnedProjects, ["original"]);

  const capped = Array.from({ length: 64 }, (_, i) => {
    const root = join(base, `cap-${i}`);
    return { root, key: process.platform === "win32" ? root.toLowerCase() : root };
  });
  writeFileSync(path, JSON.stringify({ version: 1, pinned: [], archived: {}, sidebarFolderGroups: capped }));
  assert.deepEqual(await updateSidebarFolderGroup(join(base, "overflow"), true, path), { changed: false, full: true });
  assert.equal(readSidebarState(path).sidebarFolderGroups.length, 64);

  const corrupt = JSON.stringify({ version: 1, pinned: [], archived: {}, sidebarFolderGroups: [{ root: a, key: "/wrong" }] });
  writeFileSync(path, corrupt);
  assert.deepEqual(readSidebarState(path), { version: 1, pinned: [], archived: {} });
  await assert.rejects(updateSidebarFolderGroup(b, true, path), /Corrupt sidebar state/);
  assert.equal(readFileSync(path, "utf8"), corrupt);
});

test("a malformed project name field makes the state corrupt, like the other fields", async (t) => {
  const path = fixture(t);
  writeFileSync(path, JSON.stringify({ version: 1, pinned: [], archived: {}, projectNames: { "/work/a": "" } }));
  assert.deepEqual(readSidebarState(path), { version: 1, pinned: [], archived: {} });
  await assert.rejects(updateProjectName("/work/b", "B", path), /Corrupt sidebar state/);
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "sidebar-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = getSidebarStatePath(dir);
  mkdirSync(dirname(path));
  return path;
}

test("missing state seeds legacy pins and migrates without touching the old file", async (t) => {
  const path = fixture(t);
  const legacy = join(dirname(path), "pinned-sessions.json");
  writeFileSync(legacy, '["old"]');
  assert.deepEqual(readSidebarState(path), { version: 1, pinned: ["old"], archived: {} });
  assert.equal(existsSync(path), false, "reads do not write");
  await updateSidebarState(["new"], { pinned: true }, path);
  assert.deepEqual(readSidebarState(path).pinned, ["old", "new"]);
  assert.equal(readFileSync(legacy, "utf8"), '["old"]');
  writeFileSync(legacy, '["ignored"]');
  assert.deepEqual(readSidebarState(path).pinned, ["old", "new"]);
});

test("pin and archive exclude each other, and unknown fields survive writes", async (t) => {
  const path = fixture(t);
  writeFileSync(path, JSON.stringify({ version: 1, pinned: ["a"], archived: {}, projectOrder: ["p2", "p1"], future: { keep: true } }));
  await updateSidebarState(["a"], { archived: true }, path);
  let state = readSidebarState(path);
  assert.deepEqual(state.pinned, []);
  assert.equal(new Date(state.archived.a).toISOString(), state.archived.a);
  await updateSidebarState(["a"], { pinned: true }, path);
  state = readSidebarState(path);
  assert.deepEqual(state.pinned, ["a"]);
  assert.deepEqual(state.archived, {});
  assert.deepEqual(state.projectOrder, ["p2", "p1"]);
  assert.deepEqual(state.future, { keep: true });
  await updateSidebarState(["b"], { archived: true }, path);
  await updateSidebarState(["b"], { archived: false }, path);
  assert.deepEqual(readSidebarState(path).archived, {});
});

test("corrupt state reads as empty but refuses writes and preserves its exact bytes", async (t) => {
  const path = fixture(t);
  for (const text of ["{broken", "null", "[]", '{"version":2,"pinned":[],"archived":{}}', '{"version":1,"pinned":[],"archived":{"a":"invalid"}}']) {
    writeFileSync(path, text);
    assert.deepEqual(readSidebarState(path), { version: 1, pinned: [], archived: {} });
    await assert.rejects(updateSidebarState(["a"], { pinned: true }, path), /Corrupt sidebar state.*refusing to overwrite/);
    assert.equal(readFileSync(path, "utf8"), text);
  }
});

test("concurrent first writes preserve migration and both updates under the file lock", async (t) => {
  const path = fixture(t);
  writeFileSync(join(dirname(path), "pinned-sessions.json"), '["legacy"]');
  await Promise.all([
    updateSidebarState(["a"], { pinned: true }, path),
    updateSidebarState(["b"], { archived: true }, path),
  ]);
  const state = readSidebarState(path);
  assert.deepEqual(new Set(state.pinned), new Set(["legacy", "a"]));
  assert.ok(state.archived.b);
});

test("deletion cleanup removes only specified pins/archives and preserves project state under concurrent writes", async (t) => {
  const path = fixture(t);
  writeFileSync(path, JSON.stringify({ version: 1, pinned: ["delete-pin", "keep-pin"], archived: { "delete-archive": "2026-01-01", "keep-archive": "2026-01-01" }, projectOrder: ["project"], projectNames: { project: "Keep" }, future: true }));
  await Promise.all([
    removeSidebarSessions(["delete-pin", "delete-archive"], path),
    updateSidebarState(["new-pin"], { pinned: true }, path),
  ]);
  const state = readSidebarState(path);
  assert.deepEqual(new Set(state.pinned), new Set(["keep-pin", "new-pin"]));
  assert.deepEqual(state.archived, { "keep-archive": "2026-01-01" });
  assert.deepEqual(state.projectOrder, ["project"]);
  assert.deepEqual(state.projectNames, { project: "Keep" });
  assert.equal(state.future, true);
  const bytes = readFileSync(path, "utf8");
  await removeSidebarSessions(["gone"], path);
  assert.equal(readFileSync(path, "utf8"), bytes);
  writeFileSync(path, "{broken");
  await assert.rejects(removeSidebarSessions(["keep-pin"], path), /Corrupt/);
  assert.equal(readFileSync(path, "utf8"), "{broken");
});

test("invalid ids and ambiguous updates are rejected before creating state", async (t) => {
  const path = fixture(t);
  await assert.rejects(updateSidebarState(["__proto__"], { archived: true }, path), /Invalid session ids/);
  await assert.rejects(updateSidebarState(["a"], { archived: true, pinned: true }, path), /exactly one/);
  assert.equal(existsSync(path), false);
});
}

// === sidebar-state.cache.test.mjs ===
{
const { readSidebarSnapshot, readSidebarState, updateSidebarState, updateSidebarReadAt } = await createJiti(import.meta.url).import("./sidebar-state.ts");
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "sidebar-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "sidebar-state.json");
}
const state = (readAt = {}) => ({ version: 1, pinned: [], archived: {}, readAt });

test("unchanged sidebar polls reuse the parsed, validated state for thousands of reads", (t) => {
  const path = fixture(t);
  const contents = JSON.stringify(state(Object.fromEntries(Array.from({ length: 2300 }, (_, i) => [`session-${i}`, 100]))));
  writeFileSync(path, contents);
  const parse = t.mock.method(JSON, "parse");
  const first = readSidebarSnapshot(path);
  for (let i = 0; i < 20; i++) {
    assert.equal(readSidebarState(path), first.state);
    assert.equal(readSidebarSnapshot(path).readAtVersion, first.readAtVersion);
  }
  assert.equal(parse.mock.calls.filter((call) => call.arguments[0] === contents).length, 1);
});
test("cache detects external replacement with the same size/mtime, in-place edits and legacy migration", (t) => {
  const path = fixture(t);
  const legacy = join(path, "..", "pinned-sessions.json");
  writeFileSync(legacy, '["a"]');
  assert.deepEqual(readSidebarState(path).pinned, ["a"]);
  writeFileSync(legacy, '["b"]');
  const later = new Date(Date.now() + 1000); utimesSync(legacy, later, later);
  assert.deepEqual(readSidebarState(path).pinned, ["b"]);
  writeFileSync(path, JSON.stringify(state({ a: 100 })));
  const first = readSidebarSnapshot(path);
  const original = statSync(path);
  const replacement = `${path}.tmp`;
  writeFileSync(replacement, JSON.stringify(state({ a: 200 })));
  utimesSync(replacement, original.atime, original.mtime);
  renameSync(replacement, path);
  const second = readSidebarSnapshot(path);
  assert.deepEqual(second.state.readAt, { a: 200 });
  assert.notEqual(second.readAtVersion, first.readAtVersion);
  writeFileSync(path, JSON.stringify(state({ a: 300 })));
  utimesSync(path, later, later);
  assert.deepEqual(readSidebarState(path).readAt, { a: 300 });
});
test("symlink targets are statted and deletion never leaves a stale read map", (t) => {
  const path = fixture(t);
  const target = `${path}.target`;
  writeFileSync(target, JSON.stringify(state({ a: 100 })));
  symlinkSync(target, path);
  const first = readSidebarSnapshot(path);
  writeFileSync(`${target}.tmp`, JSON.stringify(state({ a: 200 })));
  renameSync(`${target}.tmp`, target);
  assert.deepEqual(readSidebarState(path).readAt, { a: 200 });
  unlinkSync(path);
  const missing = readSidebarSnapshot(path);
  assert.equal(missing.state.readAt, undefined);
  assert.notEqual(missing.readAtVersion, first.readAtVersion);
});

test("locked writes invalidate cached state but only read changes advance the read version", async (t) => {
  const path = fixture(t);
  writeFileSync(path, JSON.stringify(state({ a: 100 })));
  const first = readSidebarSnapshot(path);
  await updateSidebarState(["pin"], { pinned: true }, path);
  const pinned = readSidebarSnapshot(path);
  assert.deepEqual(pinned.state.pinned, ["pin"]);
  assert.equal(pinned.readAtVersion, first.readAtVersion);
  await updateSidebarReadAt(["a"], 200, { a: 150 }, path);
  const read = readSidebarSnapshot(path);
  assert.equal(read.state.readAt.a, 200);
  assert.notEqual(read.readAtVersion, pinned.readAtVersion);
  assert.equal(first.state.readAt.a, 100, "a cached response must not be mutated by a write");
  writeFileSync(path, "{broken");
  assert.deepEqual(readSidebarState(path), { version: 1, pinned: [], archived: {} });
  await assert.rejects(updateSidebarState(["pin"], { pinned: false }, path), /Corrupt/);
  assert.equal(readFileSync(path, "utf8"), "{broken");
});
}
