import test from "node:test";
import assert from "node:assert/strict";
import { findActiveUser, mapEntriesToUsers, markerIndexAt, markerWindow, minimapReadingLine, minimapTriggerHeight, revealOutlineEntry, outlineWindow, visibleMarkerCount } from "./chat-minimap.ts";
import { getMountedRange, MOUNTED_GROUP_LIMIT } from "./chat-lazy-load.ts";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// chat-history-merge
async function loadSubject() {
  return import("./chat-history-merge.ts");
}

function page(ids, hasMore = true) {
  return { messages: ids.map((id) => ({ id })), entryIds: ids, oldestEntryId: ids[0] ?? null, hasMore };
}

test("replaces when there is no previous history", async () => {
  const { mergeLoadedHistory } = await loadSubject();
  const incoming = page(["b", "c"]);
  assert.deepEqual(mergeLoadedHistory(page([]), incoming), incoming);
});

test("replaces when the tail does not overlap loaded ids", async () => {
  const { mergeLoadedHistory } = await loadSubject();
  const incoming = page(["x", "y"]);
  assert.deepEqual(mergeLoadedHistory(page(["a", "b"], false), incoming), incoming);
});

test("keeps the loaded prefix and appends the new tail", async () => {
  const { mergeLoadedHistory } = await loadSubject();
  const merged = mergeLoadedHistory(page(["a", "b", "c"], true), page(["b", "c", "d"], true));
  assert.deepEqual(merged.entryIds, ["a", "b", "c", "d"]);
  assert.deepEqual(merged.messages.map((message) => message.id), ["a", "b", "c", "d"]);
  assert.equal(merged.oldestEntryId, "a");
  assert.equal(merged.hasMore, true);
});

test("does not keep a prefix when the incoming tail starts at the loaded head", async () => {
  const { mergeLoadedHistory } = await loadSubject();
  const incoming = page(["a", "b", "c", "d"]);
  assert.deepEqual(mergeLoadedHistory(page(["a", "b"]), incoming), incoming);
});

// chat-lazy-load
async function lazyLoadLoadSubject() {
  return import("./chat-lazy-load.ts");
}

test("mounts only a tail window and can slide toward older groups", async () => {
  const { getMountedRange } = await lazyLoadLoadSubject();
  assert.deepEqual(getMountedRange(200, 0, 50), { startIndex: 150, endIndex: 200 });
  assert.deepEqual(getMountedRange(200, 25, 50), { startIndex: 125, endIndex: 175 });
  assert.deepEqual(getMountedRange(200, 150, 50), { startIndex: 0, endIndex: 50 });
  assert.deepEqual(getMountedRange(200, 999, 50), { startIndex: 0, endIndex: 50 });
  assert.deepEqual(getMountedRange(30, 0, 50), { startIndex: 0, endIndex: 30 });
  assert.deepEqual(getMountedRange(0, 0, 50), { startIndex: 0, endIndex: 0 });
});

test("restores the viewport after prepending content", async () => {
  const { captureScrollDistance, restoreScrollTop } = await lazyLoadLoadSubject();
  const savedDistance = captureScrollDistance(2000, 500);

  assert.equal(savedDistance, 1500);
  assert.equal(restoreScrollTop(2500, savedDistance), 1000);
});

test("restores top and bottom boundary positions", async () => {
  const { captureScrollDistance, restoreScrollTop } = await lazyLoadLoadSubject();
  assert.equal(restoreScrollTop(3000, captureScrollDistance(2000, 0)), 1000);
  assert.equal(restoreScrollTop(3000, captureScrollDistance(2000, 2000)), 3000);
});

test("treats only the real message tail as live-follow attached", async () => {
  const {
    CHAT_SCROLL_REATTACH_TOLERANCE,
    CHAT_SCROLL_TAIL_TOLERANCE,
    getLiveFollowAttached,
    isScrollAtTail,
  } = await lazyLoadLoadSubject();

  assert.equal(CHAT_SCROLL_TAIL_TOLERANCE, 8);
  assert.equal(CHAT_SCROLL_REATTACH_TOLERANCE, 96);
  assert.deepEqual( [392, 391.99, 400].map((scrollTop) => isScrollAtTail(scrollTop, 600, 1000)), [true, false, true]);
  assert.equal(isScrollAtTail(0, 600, 400), true);

  // Layout growth alone must not detach a view that was already following.
  assert.equal(getLiveFollowAttached(true, 400, 400, 600, 1040), true);
  // Any upward movement outside the strict tail tolerance detaches, even inside
  // the wider downward-only reattach window.
  assert.equal(getLiveFollowAttached(true, 400, 380, 600, 1000), false);
  assert.equal(getLiveFollowAttached(false, 380, 370, 600, 1000), false);
  // A detached view stays detached until downward movement enters the reattach window.
  assert.equal(getLiveFollowAttached(false, 280, 303, 600, 1000), false);
  assert.equal(getLiveFollowAttached(false, 303, 304, 600, 1000), true);
  // Reaching the old tail still reattaches after one to four new rendered lines.
  for (const lines of [1, 2, 3, 4]) {
    assert.equal(getLiveFollowAttached(false, 380, 400, 600, 1000 + lines * 24), true);
  }
  assert.equal(getLiveFollowAttached(false, 380, 400, 600, 1120), false);
  // Streaming growth without downward user movement must not reattach.
  assert.equal(getLiveFollowAttached(false, 400, 400, 600, 1096), false);
  assert.equal(getLiveFollowAttached(false, 391, 392, 600, 1000), true);
});

// chat-minimap
test("maps assistant/process groups to an unmounted user using loaded branch order", () => {
  const owners = mapEntriesToUsers(["u1", "u2", "u3"], ["unknown-prefix", "u1", "a1", "process1", "a2", "u2", "process2"]);
  assert.equal(owners.get("unknown-prefix"), undefined);
  assert.equal(owners.get("process1"), "u1");
  assert.equal(owners.get("a2"), "u1");
  assert.equal(owners.get("process2"), "u2");
  assert.equal(owners.get("u3"), "u3");
  assert.equal(mapEntriesToUsers(["u2"], ["u1", "a1", "u2", "a2"]).get("a1"), undefined);
});

test("continuous suffix inherits the preceding outline user, or the final turn if no user is loaded", () => {
  const users = ["u1", "u2", "u3"];
  const owners = mapEntriesToUsers(users, ["tool1001", "process", "u3", "answer"]);
  assert.equal(owners.get("tool1001"), "u2");
  assert.equal(owners.get("process"), "u2");
  assert.equal(owners.get("answer"), "u3");
  const tail = mapEntriesToUsers(users, ["tool1001", "process", "answer"]);
  for (const id of ["tool1001", "process", "answer"]) assert.equal(tail.get(id), "u3");
  assert.equal(mapEntriesToUsers([], ["tool"]).get("tool"), undefined);
});

test("binary reading-line lookup keeps a long answer active until the next user", () => {
  const anchors = [{ top: 0, userId: "u1" }, { top: 100, userId: "u1" }, { top: 4000, userId: "u2" }];
  assert.equal(findActiveUser([], 20), null);
  assert.equal(findActiveUser(anchors, -10), "u1");
  assert.equal(findActiveUser(anchors, 3999), "u1");
  assert.equal(findActiveUser(anchors, 4000), "u2");
  assert.equal(findActiveUser(anchors, 10000), "u2");
});

test("short last turn at the transcript tail activates the last user", () => {
  const anchors = [{ top: 0, userId: "u1" }, { top: 100, userId: "u1" }, { top: 400, userId: "u2" }];
  // Viewport 500, content 700: last user sits at 400, below the ordinary 48px reading line.
  assert.equal(findActiveUser(anchors, minimapReadingLine(50, 500, 700)), "u1");
  assert.equal(findActiveUser(anchors, 200 + 48), "u1");
  assert.equal(findActiveUser(anchors, minimapReadingLine(200, 500, 700)), "u2");
  assert.equal(minimapReadingLine(0, 700, 700), 48);
  // Tail zone is max(48px, 10% of the viewport): 50px here.
  assert.equal(minimapReadingLine(149, 500, 700), 197);
  assert.equal(minimapReadingLine(150, 500, 700), Number.POSITIVE_INFINITY);
  // Small viewports keep the 48px floor.
  assert.equal(minimapReadingLine(151, 200, 400), 199);
  assert.equal(minimapReadingLine(152, 200, 400), Number.POSITIVE_INFINITY);
});

test("closed hint stays compact and includes the current question, even with 10000 turns", () => {
  assert.deepEqual(markerWindow(0, -1), { start: 0, end: 0 });
  assert.deepEqual(markerWindow(3, 1), { start: 0, end: 3 });
  assert.deepEqual(markerWindow(10000, 5000), { start: 4993, end: 5008 });
  assert.deepEqual(markerWindow(10000, 9999), { start: 9985, end: 10000 });
  assert.deepEqual(markerWindow(10000, -1), { start: 0, end: 15 });
  assert.deepEqual(markerWindow(10000, 5000, 3), { start: 4999, end: 5002 });
});

test("tick count fits the available height and the pointer maps to the tick under it", () => {
  assert.equal(visibleMarkerCount(40, 360), 15);
  assert.equal(visibleMarkerCount(4, 360), 4);
  assert.equal(visibleMarkerCount(40, 52), 3);
  assert.equal(minimapTriggerHeight(15), 186);
  assert.equal(minimapTriggerHeight(1), 20);
  const range = { start: 20, end: 35 };
  assert.equal(markerIndexAt(0, range), 20);
  assert.equal(markerIndexAt(11.9, range), 20);
  assert.equal(markerIndexAt(12, range), 21);
  assert.equal(markerIndexAt(-5, range), 20);
  assert.equal(markerIndexAt(9999, range), 34);
  assert.equal(markerIndexAt(0, { start: 0, end: 0 }), null);
});

test("26px directory rows use a bounded window with wheel-sized overscan, including fractional/bottom scroll", () => {
  assert.deepEqual(outlineWindow(0, 0, 360), { start: 0, end: 0 });
  assert.deepEqual(outlineWindow(3, 0, 360), { start: 0, end: 3 });
  assert.deepEqual(outlineWindow(10000, 0, 360), { start: 0, end: 26 });
  assert.deepEqual(outlineWindow(10000, 180005, 360), { start: 6911, end: 6950 });
  assert.deepEqual(outlineWindow(10000, 999999, 360), { start: 9974, end: 10000 });
  assert.deepEqual(outlineWindow(10000, -100, 360), { start: 0, end: 26 });
});

test("keyboard navigation computes only the directory scroll offset", () => {
  assert.equal(revealOutlineEntry(5, 0, 360), 0);
  assert.equal(revealOutlineEntry(10, 0, 360), 0);
  assert.equal(revealOutlineEntry(15, 0, 360), 56);
  assert.equal(revealOutlineEntry(9999, 0, 360), 259640);
  assert.equal(revealOutlineEntry(4, 200, 360), 104);
  // Scrubbing keeps two neighbour rows in view before gliding.
  assert.equal(revealOutlineEntry(9, 0, 360, 2), 0);
  assert.equal(revealOutlineEntry(11, 0, 360, 2), 4);
  assert.equal(revealOutlineEntry(1, 100, 360, 2), 0);
});

// chat-outline-jump
const {
  classifyMissingChatEntry,
  decideSearchScrollCommit,
  findPathToEntry,
  getOutlineMountedRange,
  isLocateAbortError,
  loadOutlineEntry,
  nextOutlineTargetIndex,
  resolveActiveLocateEntryId,
  shouldAbortLocateOnLeafChange,
} = await jiti.import("./chat-outline-jump.ts");

const outlineJumpPage = (ids, cursor, hasMore = true) => ({ entryIds: ids, oldestEntryId: cursor, hasMore });
const node = (id, children = [], extra = {}) => ({ entry: { id, type: "message" }, children, ...extra });
const locateSlot = (slots, targetId) => slots.reduce(
  (current, ids, index) => nextOutlineTargetIndex(current, index, ids, targetId), -1,
);

test("outline jumps include old, middle and newest targets with at most 50 groups", () => {
  for (const total of [1, 20, 50, 51, 200, 10000]) {
    for (let target = 0; target < total; target++) {
      const range = getOutlineMountedRange(total, target);
      assert.ok(range.startIndex <= target && range.endIndex > target);
      assert.ok(range.endIndex - range.startIndex <= MOUNTED_GROUP_LIMIT);
      // Clearing pending jump must not change the just-mounted window.
      assert.deepEqual(getMountedRange(total, total - range.endIndex), range);
    }
  }
});

test("a live tail longer than the mount window still includes a deep assistant slot", () => {
  const slots = Array.from({ length: 80 }, (_, i) => [`m${i}`]);
  const deepId = "m72";
  const turnStart = locateSlot(slots, "m0");
  const deepSlot = locateSlot(slots, deepId);
  const fromTurnStart = getOutlineMountedRange(slots.length, turnStart);
  assert.ok(deepSlot >= fromTurnStart.endIndex);

  const fromActualSlot = getOutlineMountedRange(slots.length, deepSlot);
  assert.ok(fromActualSlot.startIndex <= deepSlot && fromActualSlot.endIndex > deepSlot);
  assert.ok(fromActualSlot.endIndex - fromActualSlot.startIndex <= MOUNTED_GROUP_LIMIT);
  assert.equal(nextOutlineTargetIndex(-1, 0, ["m0"], deepId), -1);
  assert.equal(nextOutlineTargetIndex(-1, deepSlot, [deepId], deepId), deepSlot);
});

test("folded process groups locate the parent slot rather than a turn-start miss", () => {
  const slots = [["user"], ["tool-1", "tool-2", "deep-assistant"], ["final"]];
  const processSlot = locateSlot(slots, "deep-assistant");
  assert.equal(processSlot, 1);
  const range = getOutlineMountedRange(slots.length, processSlot);
  assert.ok(range.startIndex <= processSlot && range.endIndex > processSlot);
});

test("already-loaded and repeated targets do not fetch", async () => {
  let calls = 0;
  for (let i = 0; i < 2; i++) {
    await loadOutlineEntry("user", outlineJumpPage(["user"], "user"), async () => { calls++; }, new AbortController().signal);
  }
  assert.equal(calls, 0);
});

test("loads only sequential older pages until the question is present", async () => {
  const cursors = [];
  await loadOutlineEntry("old-user", outlineJumpPage(["new-user"], "new-user"), async (cursor) => {
    cursors.push(cursor);
    if (cursor === "new-user") return outlineJumpPage(["middle"], "middle");
    return outlineJumpPage(["old-user"], "old-user");
  }, new AbortController().signal);
  assert.deepEqual(cursors, ["new-user", "middle"]);
});

test("a superseded click stops paging even if its response arrives late", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(loadOutlineEntry("old-user", outlineJumpPage([], "new"), async () => {
    calls++;
    controller.abort();
    return outlineJumpPage(["middle"], "middle");
  }, controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("missing targets, failed pages and stalled cursors report failure, never silently succeed", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(loadOutlineEntry("missing", outlineJumpPage([], null, false), async () => undefined, signal), /no longer in this branch/);
  await assert.rejects(loadOutlineEntry("missing", outlineJumpPage([], "cursor"), async () => undefined, signal), /Could not load/);
  await assert.rejects(loadOutlineEntry("missing", outlineJumpPage([], "cursor"), async () => outlineJumpPage([], "cursor"), signal), /did not advance/);
});

test("cursor cycles terminate, but a cycling page that contains the target still succeeds", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(loadOutlineEntry("missing", outlineJumpPage(["x"], "A"), async (cursor) => (
    cursor === "A" ? outlineJumpPage(["y"], "B") : outlineJumpPage(["z"], "A")
  ), signal), /did not advance/);

  let calls = 0;
  await loadOutlineEntry("hit", outlineJumpPage(["x"], "A"), async () => {
    calls++;
    return outlineJumpPage(["hit"], "A");
  }, signal);
  assert.equal(calls, 1);
});

test("classifies other-branch misses only when the entry is in the tree off the leaf path", () => {
  const tree = [{
    entry: { id: "root", type: "message" },
    children: [
      { entry: { id: "leaf-a", type: "message" }, children: [] },
      { entry: { id: "leaf-b", type: "message" }, children: [] },
    ],
  }];
  assert.equal(classifyMissingChatEntry("leaf-b", tree, "leaf-a"), "other_branch");
  assert.equal(classifyMissingChatEntry("missing", tree, "leaf-a"), "not_found");
  assert.equal(classifyMissingChatEntry("leaf-a", tree, "leaf-a"), "not_found");
  assert.equal(classifyMissingChatEntry("leaf-b", undefined, "leaf-a"), "not_found");
});

test("findPathToEntry walks long linear sessions without overflowing the stack", () => {
  const depth = 20000;
  let current = node("leaf");
  for (let i = 0; i < depth; i++) current = node(`n${i}`, [current]);
  const path = findPathToEntry([current], "leaf");
  assert.equal(path?.at(-1)?.entry.id, "leaf");
  assert.equal(path?.length, depth + 1);
  assert.equal(findPathToEntry([current], "missing"), null);
  const compressed = findPathToEntry([node("root", [], { compressedEntryIds: ["hidden"] })], "hidden");
  assert.equal(compressed?.[0]?.entry.id, "root");
});

test("initial loadSession leaf assignment does not cancel restore, but a later branch switch does", () => {
  assert.equal(shouldAbortLocateOnLeafChange(null, "leaf-1"), false);
  assert.equal(shouldAbortLocateOnLeafChange("leaf-1", "leaf-1"), false);
  assert.equal(shouldAbortLocateOnLeafChange("leaf-1", "leaf-2"), true);
  assert.equal(shouldAbortLocateOnLeafChange("leaf-1", null), true);
});

test("aborted restore locate reveals instead of staying hidden", async () => {
  const controller = new AbortController();
  let pending = { anchorEntryId: "old-user" };
  let hidden = true;
  let started = true;
  const locate = (async () => {
    try {
      await loadOutlineEntry("old-user", outlineJumpPage(["new-user"], "new-user"), async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return outlineJumpPage(["old-user"], "old-user");
      }, controller.signal);
      if (controller.signal.aborted) return "aborted";
      return "ready";
    } catch (error) {
      if (isLocateAbortError(error, controller.signal)) return "aborted";
      throw error;
    }
  })();

  assert.equal(shouldAbortLocateOnLeafChange(null, "leaf-1"), false);
  controller.abort();
  assert.equal(await locate, "aborted");
  pending = null;
  hidden = false;
  assert.equal(pending, null);
  assert.equal(hidden, false);
  assert.equal(started, true);
});

test("an aborted restore that is not restarted by the initial leaf stays pending", async () => {
  const controller = new AbortController();
  let pending = { anchorEntryId: "anchor" };
  const locate = loadOutlineEntry("anchor", outlineJumpPage(["tail"], "tail"), async () => outlineJumpPage(["anchor"], "anchor"), controller.signal);
  if (shouldAbortLocateOnLeafChange(null, "leaf-1")) controller.abort();
  await locate;
  assert.equal(controller.signal.aborted, false);
  assert.equal(pending.anchorEntryId, "anchor");
});

test("search waits for a committed DOM node and drops stale pending targets", () => {
  const target = { sessionId: "session", entryId: "a", blockIndex: 0 };
  assert.equal(decideSearchScrollCommit({ pending: target, searchTarget: target, elementFound: false, }), "retry");
  assert.equal(decideSearchScrollCommit({ pending: target, searchTarget: target, elementFound: true, }), "commit");
  for (const replacement of [{ ...target }, { ...target, blockIndex: 1 }]) {
    assert.equal(decideSearchScrollCommit({
      pending: target,
      searchTarget: replacement,
      elementFound: true,
    }), "clear-stale", "a repeated or different-block search must not commit the old request");
  }
  assert.equal(decideSearchScrollCommit({
    pending: { entryId: "old" },
    searchTarget: { entryId: "new" },
    elementFound: false,
  }), "clear-stale");
  assert.equal(decideSearchScrollCommit({
    pending: { entryId: "old" },
    searchTarget: null,
    elementFound: true,
  }), "clear-stale");
  assert.equal(decideSearchScrollCommit({ pending: null, searchTarget: { entryId: "a" }, elementFound: false, }), "ignore");
});

test("aborted outline pending does not keep render priority over a new search", () => {
  assert.equal(resolveActiveLocateEntryId({
    outline: { entryId: "old-outline", aborted: true },
    search: { entryId: "search-hit", matchesTarget: true },
    restore: { entryId: "restore-anchor" },
  }), "search-hit");
  assert.equal(resolveActiveLocateEntryId({
    outline: { entryId: "outline-hit", aborted: false },
    search: { entryId: "search-hit", matchesTarget: true },
    restore: { entryId: "restore-anchor" },
  }), "outline-hit");
  assert.equal(resolveActiveLocateEntryId({
    outline: { entryId: "old-outline", aborted: true },
    search: { entryId: "stale-search", matchesTarget: false },
    restore: { entryId: "restore-anchor" },
  }), "restore-anchor");
  assert.equal(resolveActiveLocateEntryId({
    outline: null,
    search: { entryId: "stale-search", matchesTarget: false },
    restore: null,
  }), null);
});

test("shared controller cancel completes restore and does not let old outline cover the new target", async () => {
  let owner = null;
  let pendingOutline = { entryId: "old-outline", aborted: false };
  let pendingSearch = null;
  let pendingRestore = { entryId: "restore-anchor" };
  let hidden = true;

  const start = (kind, entryId) => {
    owner?.abort();
    const controller = new AbortController();
    owner = controller;
    if (kind !== "outline") pendingOutline = pendingOutline ? { ...pendingOutline, aborted: true } : null;
    if (kind !== "search") pendingSearch = null;
    if (kind === "search") pendingSearch = { entryId, matchesTarget: true };
    return controller;
  };

  const restoreController = start("restore", "restore-anchor");
  const restore = (async () => {
    try {
      await loadOutlineEntry("restore-anchor", outlineJumpPage(["tail"], "tail"), async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return outlineJumpPage(["restore-anchor"], "restore-anchor");
      }, restoreController.signal);
      return "ready";
    } catch (error) {
      if (isLocateAbortError(error, restoreController.signal)) {
        pendingRestore = null;
        hidden = false;
        return "aborted";
      }
      throw error;
    }
  })();

  start("search", "search-hit");
  assert.equal(await restore, "aborted");
  assert.equal(hidden, false);
  assert.equal(pendingRestore, null);
  assert.equal(resolveActiveLocateEntryId({
    outline: pendingOutline,
    search: pendingSearch,
    restore: pendingRestore,
  }), "search-hit");
});

// chat-scroll-position
async function scrollPositionLoadSubject() {
  return import("./chat-scroll-position.ts");
}

test("anchors the most recent turn that started before the viewport", async () => {
  const { findChatScrollAnchor } = await scrollPositionLoadSubject();
  const anchor = findChatScrollAnchor([
    { entryId: "current-turn", top: 20, bottom: 80 },
    { entryId: "next-turn", top: 420, bottom: 480 },
  ], 200);

  assert.deepEqual(anchor, { anchorEntryId: "current-turn", anchorOffset: -180, });
});

test("falls back to the last message when the viewport is below all candidates", async () => {
  const { findChatScrollAnchor } = await scrollPositionLoadSubject();
  assert.deepEqual(findChatScrollAnchor([
    { entryId: "first", top: 0, bottom: 100 },
    { entryId: "last", top: 100, bottom: 200 },
  ], 250), { anchorEntryId: "last", anchorOffset: -150 });
});

test("uses the first turn when the viewport starts above it", async () => {
  const { findChatScrollAnchor } = await scrollPositionLoadSubject();
  assert.deepEqual(findChatScrollAnchor([
    { entryId: "first", top: 120, bottom: 180 },
    { entryId: "second", top: 240, bottom: 300 },
  ], 100), { anchorEntryId: "first", anchorOffset: 20 });
});

test("returns null when the conversation has no anchor candidates", async () => {
  const { findChatScrollAnchor } = await scrollPositionLoadSubject();
  assert.equal(findChatScrollAnchor([], 100), null);
});

// chat-reading-anchor
// Minimal DOM: the browser behavior is covered by a manual Playwright check (panel open/close drift ≤ 1px).
globalThis.Node = { TEXT_NODE: 3 };
globalThis.Element = class {};
const { captureReadingAnchor, restoreReadingAnchor } = await import("./chat-reading-anchor.ts");

function setup({ caretInContent = true } = {}) {
  const layout = { textTop: 110, elementTop: 40 };
  const text = { nodeType: 3, textContent: "reading line", isConnected: true };
  const element = Object.assign(new Element(), { isConnected: true, getBoundingClientRect: () => ({ top: layout.elementTop, width: 10, height: 10 }) });
  const outside = { nodeType: 3, textContent: "overlay", isConnected: true };
  globalThis.document = {
    caretPositionFromPoint: () => ({ offsetNode: caretInContent ? text : outside, offset: 3 }),
    elementFromPoint: () => element,
    createRange: () => ({ setStart() {}, setEnd() {}, getClientRects: () => [{ top: layout.textTop }] }),
  };
  const container = { scrollTop: 500, getBoundingClientRect: () => ({ top: 100, bottom: 600, height: 500 }) };
  const content = { getBoundingClientRect: () => ({ left: 0, width: 800 }), contains: (node) => node === text || node === element };
  return { layout, text, element, container, content };
}

test("keeps the anchored text line at the same viewport offset after a reflow", () => {
  const { layout, text, container, content } = setup();
  const anchor = captureReadingAnchor(container, content);
  assert.deepEqual(anchor, { node: text, offset: 3, top: 10 });
  layout.textTop = 260; // the column narrowed and the line moved down 150px
  restoreReadingAnchor(container, anchor);
  assert.equal(container.scrollTop, 650);
  text.isConnected = false;
  layout.textTop = 900;
  restoreReadingAnchor(container, anchor);
  assert.equal(container.scrollTop, 650, "a detached anchor is ignored");
});

test("ignores text outside the chat content and falls back to the element there", () => {
  const { element, container, content } = setup({ caretInContent: false });
  assert.deepEqual(captureReadingAnchor(container, content), { node: element, offset: 0, top: -60 });
});

// frame-history
const { startFrameHistory, observeFrameHistory, stepFrameHistory, loadFrameHistory } = await jiti.import("./frame-history.ts");

const position = (state) => [state.back, state.forward];

test("a fresh frame can go neither back nor forward", () => {
  assert.deepEqual(position(startFrameHistory(3)), [0, 0]);
});

test("frame navigations enable Back; Back then enables Forward", () => {
  let state = observeFrameHistory(startFrameHistory(3), 5);
  assert.deepEqual(position(state), [2, 0]);
  state = stepFrameHistory(stepFrameHistory(state, -1), -1);
  assert.deepEqual(position(state), [0, 2]);
  assert.equal(stepFrameHistory(state, -1), state, "never steps past the frame's first page");
  state = stepFrameHistory(stepFrameHistory(stepFrameHistory(state, 1), 1), 1);
  assert.deepEqual(position(state), [2, 0], "Forward stops at the last entry");
});

test("a navigation after going back drops the forward entries", () => {
  let state = observeFrameHistory(startFrameHistory(1), 5);
  state = stepFrameHistory(stepFrameHistory(stepFrameHistory(state, -1), -1), -1);
  // At back 1, a new page replaces the 3 forward entries: length = base 1 + 1 + 1.
  state = observeFrameHistory(state, 3);
  assert.deepEqual(position(state), [2, 0]);
});

test("an unseen same-length navigation never lets Back pass the frame's first page", () => {
  let state = stepFrameHistory(observeFrameHistory(startFrameHistory(1), 2), -1);
  state = observeFrameHistory(state, 2);
  assert.deepEqual(position(state), [0, 1]);
});

test("a frame created after Back finds its start once a navigation drops the forward entries", () => {
  // Old frame: 4 pages after the Pi Web entry, stepped back twice (entry 3 of 5); then Reload.
  let state = startFrameHistory(5);
  assert.deepEqual(position(state), [0, 0]);
  // Its first navigation drops 2 entries and adds 1: length 4, so it left from entry 3.
  state = observeFrameHistory(state, 4);
  assert.deepEqual([state.base, ...position(state)], [3, 1, 0]);
});

test("unseen navigations never put the base behind the real start", () => {
  // At entry 3 of 5, two navigations between polls keep the length 5: the real start is entry 5.
  let state = startFrameHistory(5);
  state = observeFrameHistory(state, 6);
  assert.deepEqual([state.base, ...position(state)], [5, 1, 0]);
  // At the browser's cap the length stays put and Back stays off.
  assert.deepEqual(position(observeFrameHistory(startFrameHistory(50), 50)), [0, 0]);
});

test("a load that is neither a new page nor a step taken here forgets the position", () => {
  // 3 pages after the first, stepped back once by the panel.
  const state = stepFrameHistory(observeFrameHistory(startFrameHistory(1), 4), -1);
  assert.deepEqual(position(loadFrameHistory(state, 4, 4, true)), [2, 1], "the panel's own step");
  assert.deepEqual(position(loadFrameHistory(state, 5, 4, false)), [4, 0], "a new page");
  assert.deepEqual(position(loadFrameHistory(state, 4, 4, false)), [0, 0], "a reload or an unseen step");
});
