import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// notes-store
const { createNote, updateNote, deleteNote, listNotes, renameTag, NoteError, NOTE_MAX_BYTES } = await jiti.import("./notes-store.ts");

function fixture(t) {
  const dir = makeTempDir(t, "pi-notes-");
  return join(dir, "pi-web", "notes.json");
}

test("notes round-trip and a stale text edit is refused with the current note", async (t) => {
  const path = fixture(t);
  assert.deepEqual(listNotes(path), []);
  const note = await createNote({ text: "idea\nmore", tag: "  release   notes " }, path);
  assert.equal(note.kind, "note");
  assert.equal(note.tag, "release notes");

  const saved = await updateNote(note.id, { text: "idea v2", baseUpdatedAt: note.updatedAt }, path);
  assert.ok(saved.updatedAt > note.updatedAt);
  await assert.rejects(updateNote(note.id, { text: "stale", baseUpdatedAt: note.updatedAt }, path),
    (error) => error instanceof NoteError && error.status === 409 && error.note.text === "idea v2");

  // Kind and tag do not move updatedAt, so they never conflict with an edit elsewhere.
  const phrase = await updateNote(note.id, { kind: "phrase", tag: "" }, path);
  assert.equal(phrase.updatedAt, saved.updatedAt);
  assert.deepEqual([listNotes(path)[0].kind, listNotes(path)[0].tag], ["phrase", null]);

  const other = await createNote({ text: "b", kind: "phrase", tag: "a" }, path);
  await createNote({ text: "c", tag: "b" }, path);
  await renameTag("a", "b", path);
  assert.deepEqual(listNotes(path).map((item) => item.tag), [null, "b", "b"]);
  await deleteNote(other.id, path);

  await deleteNote(note.id, path);
  assert.deepEqual(listNotes(path).map((item) => item.text), ["c"]);
});

test("notes reject bad input and never overwrite a corrupt file", async (t) => {
  const path = fixture(t);
  await assert.rejects(createNote({ text: "  " }, path), (error) => error.status === 400);
  await assert.rejects(createNote(null, path), (error) => error.status === 400);
  await assert.rejects(createNote({ text: "x".repeat(NOTE_MAX_BYTES + 1) }, path), (error) => error.status === 413);
  const note = await createNote({ text: "a" }, path);
  await assert.rejects(updateNote(note.id, { text: "b" }, path), (error) => error.status === 400);
  await assert.rejects(updateNote("missing", { kind: "phrase" }, path), (error) => error.status === 404);
  await assert.rejects(createNote({ text: "a", kind: "todo" }, path), (error) => error.status === 400);
  await assert.rejects(createNote({ text: "a", tag: "x".repeat(25) }, path), (error) => error.status === 400);
  await assert.rejects(renameTag("a", " ", path), (error) => error.status === 400);
  await assert.rejects(updateNote(note.id, {}, path), (error) => error.status === 400);
  await assert.rejects(updateNote(note.id, null, path), (error) => error.status === 400);
  // Deleting with a stale version keeps the note saved elsewhere.
  await assert.rejects(deleteNote(note.id, path, note.updatedAt - 1), (error) => error.status === 409 && error.note.id === note.id);
  await deleteNote(note.id, path, note.updatedAt);
  assert.equal(listNotes(path).some((item) => item.id === note.id), false);
  writeFileSync(path, "{");
  await assert.rejects(createNote({ text: "a" }, path), /Corrupt notes file/);
});

// note-text
const { noteTitle, notePreview, noteTaskCounts, toggleNoteTaskAt, groupNotesByTag, toggleTaskLines, continueTaskOnEnter } = await jiti.import("./note-text.ts");

test("note title, preview and todos", () => {
  const text = "\n# Release\n- [x] tests\n\n```md\n- [ ] not a task\n```\n1. [ ] changelog\n  * [X] nested";
  assert.equal(noteTitle(text), "Release");
  assert.equal(noteTitle("- [ ] buy milk\n- [x] eggs"), "buy milk");
  assert.equal(noteTitle("2. step"), "step");
  assert.equal(notePreview("one line"), "");
  assert.deepEqual(noteTaskCounts(text), { done: 2, total: 3 });
  assert.equal(toggleNoteTaskAt(text, text.indexOf("1. [ ]")), text.replace("1. [ ]", "1. [x]"));
  assert.equal(toggleNoteTaskAt(text, text.indexOf("* [X]")), text.replace("* [X]", "* [ ]"));
  assert.equal(toggleNoteTaskAt(text, 0), text);
  assert.equal(notePreview("t\n- [ ] a\nb"), "a b");
  // A quoted task renders a checkbox too, so it takes its place in the count.
  const quoted = "> - [ ] quoted\n> ```\n> - [ ] code\n> ```\n- [ ] plain";
  assert.deepEqual(noteTaskCounts(quoted), { done: 0, total: 2 });
});

const apply = (text, edit) => text.slice(0, edit.from) + edit.insert + text.slice(edit.to);

test("the todo button toggles the caret's line or every selected line", () => {
  let edit = toggleTaskLines("title\nbuy milk", 8, 8);
  assert.equal(apply("title\nbuy milk", edit), "title\n- [ ] buy milk");
  assert.equal(edit.selectionStart, 14);
  edit = toggleTaskLines("  - [x] done", 12, 12);
  assert.equal(apply("  - [x] done", edit), "  done");
  assert.equal(apply("- a\n\nb\n", toggleTaskLines("- a\n\nb\n", 0, 7)), "- [ ] a\n\n- [ ] b\n");
  assert.equal(apply("- [ ] a\n- [x] b", toggleTaskLines("- [ ] a\n- [x] b", 0, 15)), "a\nb");
  assert.equal(apply("", toggleTaskLines("", 0, 0)), "- [ ] ");
});

test("Enter continues a todo list and an empty item ends it", () => {
  const text = "t\n  - [x] one";
  const edit = continueTaskOnEnter(text, text.length);
  assert.equal(apply(text, edit), "t\n  - [x] one\n  - [ ] ");
  assert.equal(edit.selectionStart, apply(text, edit).length);
  const empty = "a\n- [ ] ";
  assert.equal(apply(empty, continueTaskOnEnter(empty, empty.length)), "a\n");
  assert.equal(continueTaskOnEnter("plain line", 10), null);
  assert.equal(continueTaskOnEnter("- [ ] x", 2), null);
});

test("notes group by tag, untagged last, newest first inside", () => {
  const groups = groupNotesByTag([
    { id: 1, tag: null, updatedAt: 1 }, { id: 2, tag: "b", updatedAt: 2 },
    { id: 3, tag: "a", updatedAt: 3 }, { id: 4, tag: "b", updatedAt: 4 },
  ]);
  assert.deepEqual(groups.map((group) => [group.tag, group.notes.map((note) => note.id)]), [["a", [3]], ["b", [4, 2]], [null, [1]]]);
  assert.deepEqual(groupNotesByTag([]), []);
});

// note-text.render
const { toggleNoteTaskAt: textRenderToggleNoteTaskAt } = await jiti.import("./note-text.ts");
const { fromMarkdown } = await import("mdast-util-from-markdown");
const { gfm } = await import("micromark-extension-gfm");
const { gfmFromMarkdown } = await import("mdast-util-gfm");

// The offsets MarkdownBody hands back are the list items' source positions (remark + GFM).
function itemOffsets(text) {
  const offsets = [];
  const walk = (node) => {
    if (node.type === "listItem" && typeof node.checked === "boolean") offsets.push(node.position.start.offset);
    node.children?.forEach(walk);
  };
  walk(fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  return offsets;
}

test("a checkbox toggles the item the renderer placed, past code blocks and quotes", () => {
  const text = "t\n\n    - [ ] example\n\n> - [ ] quoted\n\n- [ ] real";
  const offsets = itemOffsets(text);
  assert.equal(offsets.length, 2);
  assert.equal(textRenderToggleNoteTaskAt(text, offsets[1]), text.replace("- [ ] real", "- [x] real"));
  assert.equal(textRenderToggleNoteTaskAt(text, offsets[0]), text.replace("> - [ ] quoted", "> - [x] quoted"));
});
