import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  endFileDraft,
  getFileDraft,
  findFileDraft,
  fileDraftAfterSave,
  moveFileDrafts,
  dropFileDrafts,
  setFileDraftSaving,
  isFileDraftDirty,
  markFileDraftConflict,
  rebaseFileDraft,
  setFileDraftText,
  startFileDraft,
} = await jiti.import("./file-drafts.ts");

const PATH = "/project/config.yaml";

function start(text = "a: 1\n", base = "0".repeat(64)) {
  startFileDraft(PATH, { text, base, returnMode: "source" });
  return getFileDraft(PATH).revision;
}

test("typing and a rebase keep the draft's revision; a new draft gets another", () => {
  const revision = start();
  setFileDraftText(PATH, "a: 2\n");
  assert.equal(getFileDraft(PATH).revision, revision);
  assert.ok(isFileDraftDirty(getFileDraft(PATH)));
  rebaseFileDraft(revision, "a: 2\n", "1".repeat(64));
  assert.equal(getFileDraft(PATH).revision, revision);
  assert.equal(getFileDraft(PATH).base, "1".repeat(64));
  assert.equal(isFileDraftDirty(getFileDraft(PATH)), false);
  assert.notEqual(start(), revision);
  endFileDraft(PATH);
});

test("a save's answer never reaches a draft started after it", () => {
  // A save left from the first draft; the user cancelled and edited again.
  const old = start("a: 1\n", "0".repeat(64));
  endFileDraft(PATH);
  const current = start("a: 1\n", "2".repeat(64));
  setFileDraftText(PATH, "a: 3\n");

  assert.equal(findFileDraft(old), undefined);
  rebaseFileDraft(old, "a: 9\n", "9".repeat(64));
  markFileDraftConflict(old);
  const draft = getFileDraft(PATH);
  assert.equal(draft.revision, current);
  assert.equal(draft.base, "2".repeat(64));
  assert.equal(draft.original, "a: 1\n");
  assert.equal(draft.conflict, false);

  markFileDraftConflict(current);
  assert.equal(getFileDraft(PATH).conflict, true);
  endFileDraft(PATH);
});

// A rename while a save runs moves the draft (and its tab, to another viewer). The save's
// answer must still settle it at its new path, or the draft keeps the old base and the next
// look at the file reports it changed on disk.
test("a save's answer settles its draft at the path a rename moved it to", () => {
  const MOVED = "/project/renamed.yaml";
  const revision = start("a: 1\n");
  setFileDraftText(PATH, "a: 2\n");
  const sent = getFileDraft(PATH).text;
  moveFileDrafts(PATH, MOVED);
  assert.equal(findFileDraft(revision)?.filePath, MOVED);
  assert.deepEqual(fileDraftAfterSave(revision, sent), { kind: "done", filePath: MOVED });

  // Typed on after the save was sent: editing goes on at the new path, from the saved text.
  setFileDraftText(MOVED, "a: 3\n");
  assert.deepEqual(fileDraftAfterSave(revision, sent), { kind: "typed", filePath: MOVED });
  rebaseFileDraft(revision, sent, "2".repeat(64));
  const rebased = getFileDraft(MOVED);
  assert.equal(rebased.base, "2".repeat(64));
  assert.equal(rebased.original, "a: 2\n");
  assert.equal(rebased.text, "a: 3\n");
  assert.equal(rebased.conflict, false);

  markFileDraftConflict(revision);
  assert.equal(getFileDraft(MOVED).conflict, true);
  endFileDraft(MOVED);
  assert.deepEqual(fileDraftAfterSave(revision, sent), { kind: "gone" });
});

test("move and drop use tab path matching and keep the pending save on its draft", () => {
  const from = "C:/project/src";
  const moved = "C:/project/lib/a.txt";
  const sibling = "C:/project/src-old/a.txt";
  for (const file of ["C:/Project/Src/a.txt", sibling]) startFileDraft(file, { text: "a", base: "hash", returnMode: "source" });
  const revision = getFileDraft("C:/Project/Src/a.txt").revision;
  setFileDraftSaving(revision, true);
  moveFileDrafts(from, "C:/project/lib");
  assert.equal(getFileDraft(moved).saving, true);
  setFileDraftSaving(revision, false, "offline");
  assert.equal(getFileDraft(moved).saveError, "offline");
  dropFileDrafts("c:/project/lib");
  assert.equal(findFileDraft(revision), undefined);
  assert.ok(getFileDraft(sibling));
  endFileDraft(sibling);
});

test("typing only changes the store snapshot when dirty state flips", () => {
  start();
  const clean = getFileDraft(PATH);
  setFileDraftText(PATH, "dirty");
  const dirty = getFileDraft(PATH);
  assert.notEqual(dirty, clean);
  setFileDraftText(PATH, "still dirty");
  assert.equal(getFileDraft(PATH), dirty);
  assert.equal(dirty.text, "still dirty");
  setFileDraftText(PATH, dirty.original);
  assert.notEqual(getFileDraft(PATH), dirty);
  endFileDraft(PATH);
});
