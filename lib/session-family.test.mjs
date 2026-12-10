import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const { canDeleteFamilyMember, familiesToArchive, listSessionFamilies } = await makeJiti(import.meta.url).import("./session-family.ts");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function session(id, { cwd = "/work/alpha", modified = NOW - 30 * DAY, ...rest } = {}) {
  return { id, path: `/s/${id}.jsonl`, cwd, created: iso(modified), modified: iso(modified), messageCount: 2, firstMessage: id, ...rest };
}
const subagent = (id, parent, status = "completed", rest = {}) =>
  session(id, { relation: { kind: "subagent", parentSessionId: parent, profile: "explore", status }, ...rest });

function archiveIds(olderThanMs) {
  const sessions = [
    session("old"),
    session("pinned"),
    session("running"),
    subagent("running-child", "running"),
    session("unread"),
    session("errored"),
    session("selected"),
    session("open-in-split"),
    session("transient", { transient: true }),
    session("recent", { modified: NOW - DAY }),
    session("archived"),
    session("other", { cwd: "/work/beta" }),
  ];
  return familiesToArchive({
    families: listSessionFamilies(sessions),
    projectKey: "/work/alpha",
    archived: { archived: iso(NOW) },
    pinnedIds: new Set(["pinned"]),
    runningIds: new Set(["running-child"]),
    // The sidebar passes unread and unseen-error ids together.
    unreadIds: new Set(["unread", "errored"]),
    selectedSessionId: "selected",
    visibleSessionIds: new Set(["open-in-split"]),
    now: NOW,
    olderThanMs,
  }).map((family) => family.root.id).sort();
}

test("archive older takes only families inactive for 7 days, skipping pinned, running, unread, errored, open and transient", () => {
  assert.deepEqual(archiveIds(undefined), ["old"]);
});

test("archive all drops the age window and nothing else (#1969)", () => {
  assert.deepEqual(archiveIds("all"), ["old", "recent"]);
});

test("the Agents switcher deletes a side chat or a settled subagent, never a running or queued one (#1981)", () => {
  const side = session("side", { relation: { kind: "side", parentSessionId: "main" } });
  assert.equal(canDeleteFamilyMember(side, new Set()), true);
  for (const status of ["completed", "failed", "aborted", "interrupted"]) {
    assert.equal(canDeleteFamilyMember(subagent("a", "main", status), new Set()), true, status);
  }
  for (const status of ["running", "starting", "queued"]) {
    assert.equal(canDeleteFamilyMember(subagent("a", "main", status), new Set()), false, status);
  }
  // A resumed run shows in the running poll before its listed status catches up.
  assert.equal(canDeleteFamilyMember(subagent("a", "main", "completed"), new Set(["a"])), false);
  assert.equal(canDeleteFamilyMember(session("main"), new Set()), false);
});
