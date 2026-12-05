import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq } from "../../../../lib/__fixtures__/test-helpers.mjs";
import { mkdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
const jiti = makeJiti(import.meta.url);
const { GET, POST } = await jiti.import("./route.ts");
const { RoutineStore } = await jiti.import("@/lib/routines.ts");
const { projectIdentityKey } = await jiti.import("@/lib/project-identity.ts");

function fixture(t, sessions = new Map()) {
  const dir = makeTempDir(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  const registry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__piSessions = sessions;
  delete globalThis[Symbol.for("pi-web:completion-snapshot")];
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    globalThis.__piSessions = registry;
    delete globalThis[Symbol.for("pi-web:completion-snapshot")];
  });
  return dir;
}
const poll = async (query = "") => (await GET(jsonReq(`/api/agent/running${query}`, "GET"))).json();
const post = (body) => POST(jsonReq("/api/agent/running", "POST", body));

test("running poll shares server-clock reads for both panes, never reads active runs and validates input", async (t) => {
  let running = true;
  const agentDir = fixture(t, new Map([["root", { sessionId: "root", isRunning: () => running, hasSuppressedCompletionNotifications: () => false }]]));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = await poll();
  assert.equal(first.serverNow, now);
  assert.deepEqual(first.runningSessionIds, ["root"]);
  assert.deepEqual(first.readAt, {});
  await post({ readSessionIds: ["root", "other-pane"], observedAt: first.serverNow });
  let snapshot = await poll();
  assert.deepEqual(snapshot.readAt, { "other-pane": now });
  now += 100; running = false;
  const done = await poll();
  assert.equal(done.completedAt.root, now);
  assert.ok(done.completedAtVersion > first.completedAtVersion);
  const getKnown = () => poll(`?completedAtVersion=${done.completedAtVersion}`);
  const same = await getKnown();
  assert.equal(same.completedAtVersion, done.completedAtVersion);
  assert.ok(!Object.hasOwn(same, "completedAt"));
  // A delayed request carries the time the page actually saw, not its arrival time.
  now += 100;
  const samePost = await (await post({ readSessionIds: ["root"], observedAt: first.serverNow, completedAtVersion: done.completedAtVersion })).json();
  assert.equal(samePost.completedAtVersion, done.completedAtVersion);
  assert.ok(!Object.hasOwn(samePost, "completedAt"));
  snapshot = await poll();
  assert.ok(snapshot.readAt.root < snapshot.completedAt.root);
  await post({ readSessionIds: ["root", "other-pane"], observedAt: snapshot.serverNow });
  snapshot = await poll();
  assert.ok(snapshot.readAt.root >= snapshot.completedAt.root);
  assert.equal(snapshot.sessionListVersion, first.sessionListVersion, "read writes do not trigger full catalog fetches");
  const path = join(agentDir, "pi-web", "sidebar-state.json");
  const bytes = await readFile(path, "utf8");
  now += 100;
  await post({ readSessionIds: ["root"], observedAt: snapshot.serverNow });
  assert.equal(await readFile(path, "utf8"), bytes);
  running = true;
  const restarted = await getKnown();
  assert.ok(restarted.completedAtVersion > done.completedAtVersion);
  assert.deepEqual(restarted.completedAt, {});
  for (const body of [{ readSessionIds: ["root"], observedAt: now, completedAtVersion: {} }, null, {}, { readSessionIds: [] }, { readSessionIds: ["__proto__"], observedAt: now }, { readSessionIds: ["root"], observedAt: now + 1 }, { readSessionIds: ["root"], observedAt: "1" }]) assert.equal((await post(body)).status, 400);
  assert.equal((await POST(new Request("http://localhost/api/agent/running", { method: "POST", body: "x".repeat(4097) }))).status, 413);
});

test("read versions suppress unchanged payloads independently for each browser and detect external writes", async (t) => {
  const agentDir = fixture(t);
  const now = Date.now();
  const reads = Object.fromEntries(Array.from({ length: 2300 }, (_, i) => [`session-${String(i).padStart(24, "0")}`, now]));
  const path = join(agentDir, "pi-web", "sidebar-state.json");
  await mkdir(join(agentDir, "pi-web"));
  await writeFile(path, JSON.stringify({ version: 1, pinned: [], archived: {}, readAt: reads }));
  const get = (version) => poll(version ? `?readAtVersion=${version}` : "");
  const first = await get();
  assert.deepEqual(first.readAt, reads);
  assert.ok(JSON.stringify(first).length > 100_000);
  const unchanged = await get(first.readAtVersion);
  assert.equal(unchanged.readAtVersion, first.readAtVersion);
  assert.equal(Object.hasOwn(unchanged, "readAt"), false);
  assert.ok(JSON.stringify(unchanged).length < 1000);
  const samePost = await (await post({ readSessionIds: [Object.keys(reads)[0]], observedAt: now, readAtVersion: first.readAtVersion })).json();
  assert.equal(Object.hasOwn(samePost, "readAt"), false);
  const otherBrowser = await get();
  assert.deepEqual(otherBrowser.readAt, reads, "another browser still gets its own initial full snapshot");
  const changed = await (await post({ readSessionIds: ["new-read"], observedAt: now, readAtVersion: otherBrowser.readAtVersion })).json();
  assert.equal(changed.readAt["new-read"], now);
  assert.notEqual(changed.readAtVersion, first.readAtVersion);
  assert.deepEqual((await get(first.readAtVersion)).readAt, changed.readAt, "the first browser catches up after another browser writes");
  assert.equal(Object.hasOwn(await get(changed.readAtVersion), "readAt"), false);
  await writeFile(`${path}.tmp`, JSON.stringify({ version: 1, pinned: [], archived: {}, readAt: {} }));
  await rename(`${path}.tmp`, path);
  const removed = await get(changed.readAtVersion);
  assert.deepEqual(removed.readAt, {}, "external deletion must be sent explicitly, not mistaken for omission");
  assert.notEqual(removed.readAtVersion, changed.readAtVersion);
  assert.equal((await post({ readSessionIds: ["root"], observedAt: now, readAtVersion: {} })).status, 400);
});

test("scheduled routine cache expires on once fire time, invalidates on file edits, and caps unmatched enabled cron", async (t) => {
  const agentDir = fixture(t);
  const projectDir = makeTempDir(t);

  // 2026-06-01 09:00:00 local wall time; once fires at 09:01:00 local wall time.
  const baseDate = new Date(2026, 5, 1, 9, 0, 0, 0);
  let now = baseDate.getTime();
  t.mock.method(Date, "now", () => now);
  const key = projectIdentityKey(projectDir);

  // Missing routines file returns empty and caches cleanly.
  assert.deepEqual(new RoutineStore().listScheduledInputs(), { fingerprint: "missing", routines: [] });
  assert.deepEqual((await poll()).routineProjects, {});

  const store = new RoutineStore();
  const baseRoutine = (overrides) => ({
    id: "r1",
    name: "One shot",
    prompt: "Run once",
    enabled: true,
    timeoutMinutes: 30,
    schedule: { kind: "once", at: "2026-06-01T09:01" },
    target: { kind: "new_session", cwd: projectDir },
    createdAt: baseDate.toISOString(),
    updatedAt: baseDate.toISOString(),
    runs: [],
    ...overrides,
  });
  const writeRoutines = async (routines) => {
    await mkdir(join(agentDir, "pi-web"), { recursive: true });
    await writeFile(`${store.path}.tmp`, JSON.stringify({ version: 1, routines }));
    await rename(`${store.path}.tmp`, store.path);
  };

  await writeRoutines([
    baseRoutine({ id: "once", name: "Once", schedule: { kind: "once", at: "2026-06-01T09:01" } }),
    baseRoutine({ id: "daily", name: "Daily", schedule: { kind: "cron", exprs: ["0 10 * * *"] } }),
  ]);

  // Repeated listScheduledInputs() reuses the cached projection array on unchanged files.
  const snap1 = store.listScheduledInputs();
  const snap2 = store.listScheduledInputs();
  assert.equal(snap1.routines, snap2.routines);

  assert.deepEqual((await poll()).routineProjects, { [key]: ["Once", "Daily"] });
  // Still before 09:01:00 -> cache stays valid.
  now = new Date(2026, 5, 1, 9, 0, 30, 0).getTime();
  assert.deepEqual((await poll()).routineProjects, { [key]: ["Once", "Daily"] });
  // Reaching 09:01:00 expires the cache at earliestNextMs so the one-shot routine drops out.
  now = new Date(2026, 5, 1, 9, 1, 0, 0).getTime();
  assert.deepEqual((await poll()).routineProjects, { [key]: ["Daily"] });

  // External file edit invalidates immediately via fingerprint before 10:00:00.
  await writeRoutines([
    baseRoutine({ id: "daily", name: "Daily", enabled: false, schedule: { kind: "cron", exprs: ["0 10 * * *"] } }),
  ]);
  assert.notEqual(store.listScheduledInputs().routines, snap1.routines);
  assert.deepEqual((await poll()).routineProjects, {});

  // Unmatched enabled cron (20,001 minute slots before anchor) caps negative cache at exactly 60 s.
  const targetMidnight = new Date(2026, 5, 15, 0, 0, 0, 0);
  const justOutsideHorizon = targetMidnight.getTime() - 20_000 * 60_000 - 30_000; // June 1 02:39:30 local
  await writeRoutines([
    baseRoutine({
      id: "far-cron",
      name: "Far Cron",
      schedule: { kind: "cron", exprs: ["* * * * *"], repeat: { every: 14, unit: "day", anchor: targetMidnight.toISOString() } },
    }),
  ]);
  now = justOutsideHorizon;
  assert.deepEqual((await poll()).routineProjects, {});
  // At +59 s (02:40:29), the target is already within the 20,000-slot horizon, but the 60 s cache is still valid.
  now = justOutsideHorizon + 59_000;
  assert.deepEqual((await poll()).routineProjects, {});
  // At +60 s (02:40:30), the negative-cron cap expires and recomputes immediately.
  now = justOutsideHorizon + 60_000;
  assert.deepEqual((await poll()).routineProjects, { [key]: ["Far Cron"] });

  // Deleting the file clears scheduled routines.
  await rm(store.path);
  assert.deepEqual((await poll()).routineProjects, {});
});
