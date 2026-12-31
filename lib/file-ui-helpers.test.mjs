import assert from "node:assert/strict";
import test from "node:test";
import fs, { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { editPreview } from "./edit-preview.ts";
import { makeJiti, makeTempDir, readJson } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// file-drafts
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

// file-fuzzy
const { atReplaceEnd, buildAtInsertText, nextAtQuery, filterFileEntries, buildAtMentionText, buildFileAtMentionsText, buildEntriesFromFiles } = await jiti.import("./file-fuzzy.ts");

test("bounded ranking matches the stable full sort at every cutoff", () => {
  const entries = ["z/a/x", "z/x", "X", "xray", "box", "x/a", "a/x", "x", "x", "none", "x-y"]
    .flatMap((path) => [true, false].map((isDir) => ({ path, isDir })));
  for (const query of ["x", "x/", "xy", "absent"]) {
    const full = filterFileEntries(entries, query, Infinity);
    for (const limit of [-1, NaN, 0.5, ...entries.map((_, i) => i + 1)]) {
      const result = filterFileEntries(entries, query, limit);
      const expected = full.slice(0, limit);
      assert.equal(result.length, expected.length);
      result.forEach((entry, i) => assert.equal(entry, expected[i]));
    }
  }
});

test("builds closed file mentions and quotes paths containing spaces", () => {
  assert.equal(buildAtMentionText("notes/todo.md", false), "notes/todo.md ");
  assert.equal(buildAtMentionText("project files/design brief.md", false), "\"project files/design brief.md\" ");
  assert.equal(
    buildFileAtMentionsText(["notes/todo.md", "project files/design brief.md"]),
    "notes/todo.md \"project files/design brief.md\" ",
  );
  // A path that starts the prompt never reads as a command.
  assert.equal(buildAtMentionText("!date", false), "./!date ");
  assert.equal(buildAtMentionText("/export", false), '"/export" ');
  assert.equal(buildAtMentionText("/etc/hosts", false), "/etc/hosts ");
});

test("backspacing into a picked file with spaces reopens its token, and a new pick replaces all of it", () => {
  const before = "see ";
  const inserted = buildAtInsertText("My Docs/read me.md", false).text.trimEnd();
  const picked = { start: before.length, query: "", quoted: false, folder: { before, inserted } };
  const repick = (query, text, caret) => (
    text.slice(0, query.start) + buildAtInsertText("b.md", false, query.quoted).text + text.slice(atReplaceEnd(query, text, caret))
  );

  // First backspace: the space is gone and the caret sits after the closing quote.
  const closed = before + inserted;
  const first = nextAtQuery(picked, closed, closed.length);
  assert.equal(first.query, "My Docs/read me.md");
  assert.equal(first.quoted, true);
  assert.equal(repick(first, closed, closed.length), 'see "b.md" ');
  // A quote after the closed token is other text.
  assert.equal(repick(first, `${closed}"x"`, closed.length), 'see "b.md" "x"');

  // Second backspace: the closing quote is gone too.
  const open = closed.slice(0, -1);
  const second = nextAtQuery(first, open, open.length);
  assert.equal(second.query, "My Docs/read me.md");
  assert.equal(repick(second, open, open.length), 'see "b.md" ');
  // The caret moved before the closing quote instead: that quote is replaced as well.
  assert.equal(repick(second, closed, open.length), 'see "b.md" ');

  // An edit of the name or text after the closing quote ends the token.
  assert.equal(nextAtQuery(second, open.slice(0, -1), open.length - 1), null);
  assert.equal(nextAtQuery(first, `${closed}x`, closed.length + 1), null);
});

test("ranks extensions and word-start abbreviations while rejecting scattered path letters", () => {
  const entries = buildEntriesFromFiles(
    [
      "components/AppShell.terminal.test.mjs",
      "components/ChatInput.mobile-thinking-menu.test.mjs",
      "components/ChatMinimap.module.css",
      "components/ChatInput.tsx",
      "lib/export-html-skin.ts",
      "public/offline.html",
      "docs/html-preview.md",
      "data/green/绿色资产统计-20261202.html",
    ],
    ["data/empty-folder"],
    new Set(["data/green/绿色资产统计-20261202.html", "data/empty-folder"]),
  );

  const htmlHits = filterFileEntries(entries, "html", 20).map((e) => e.path);
  assert.ok(!htmlHits.includes("components/AppShell.terminal.test.mjs"));
  assert.ok(!htmlHits.includes("components/ChatInput.mobile-thinking-menu.test.mjs"));
  assert.ok(!htmlHits.includes("components/ChatMinimap.module.css"));
  assert.ok(htmlHits.includes("public/offline.html"));
  assert.ok(htmlHits.includes("data/green/绿色资产统计-20261202.html"));
  // Extension match (.html) beats mid-word substring (export-html-skin.ts).
  assert.ok(htmlHits.indexOf("public/offline.html") < htmlHits.indexOf("lib/export-html-skin.ts"));

  // Word-start abbreviation still finds ChatInput.tsx.
  assert.equal(filterFileEntries(entries, "chinp", 5)[0]?.path, "components/ChatInput.tsx");
  // Multi-word queries narrow across path and filename/extension.
  assert.deepEqual( filterFileEntries(entries, "green html", 5).map((e) => e.path), ["data/green/绿色资产统计-20261202.html"]);
  // Standalone empty directories can be matched too.
  assert.ok(filterFileEntries(entries, "empty-folder", 5).some((e) => e.path === "data/empty-folder" && e.isDir));
});

// file-links
const {
  lineRangeFromHref, resolveLocalFileHref, resolveLocalFilePath, pdfPageFromHref, shouldOpenLocalFileInApp,
} = await import("./file-links.ts");

test("source ranges ignore columns and URL selectors", () => {
  for (const [href, start, end] of [["README.md:10", 10, 10], ["src/app.ts:42:7", 42, 42], ["src/app.ts:10-20", 10, 20], ["file:///app.ts%3A3:1-8:2#x", 3, 8]]) {
    assert.deepEqual(lineRangeFromHref(href), { start, end });
  }
  for (const href of [undefined, "x.pdf#page=3", "a.md?x=:1", "a.ts:0", "a.ts:3-1", "a.ts:9007199254740992"]) assert.equal(lineRangeFromHref(href), undefined);
});

test("line fragments are decoded, whole, and secondary to path ranges", () => {
  for (const [href, start, end] of [
    ["file:///abs/a.ts#L12", 12, 12], ["file:///abs/a.ts#L12-L34", 12, 34], ["a.ts#L12-34", 12, 34],
    ["a.ts#L10C5-L12C8", 10, 12], ["a.ts#L10C5", 10, 10], ["a.ts#L10-L12C8", 10, 12],
    ["a.ts#l5", 5, 5], ["a.ts#%4C5", 5, 5], ["a.ts:3#L5", 3, 3],
  ]) assert.deepEqual(lineRangeFromHref(href), { start, end }, href);
  for (const fragment of ["L0", "L10-L5", "L10C", "L10C5-L9C8", "section-1", "page=3", "L5#extra"]) {
    assert.equal(lineRangeFromHref("a.ts#" + fragment), undefined, fragment);
  }
});

test("home paths use the server home, never the cwd or Markdown directory", () => {
  for (const resolve of [resolveLocalFileHref, resolveLocalFilePath]) {
    for (const cwd of ["/home/shared/project", "/srv/repo"]) {
      assert.equal(resolve("~/report.md", cwd, "/home/alex"), "/home/alex/report.md");
      assert.equal(resolve("~/report.md", cwd), null);
    }
    assert.equal(resolve("~", "/repo", "/Users/alex"), "/Users/alex");
    assert.equal(resolve("~draft.md", "/repo", "/root"), "/repo/~draft.md");
    assert.equal(resolve("~\\notes.md", "D:\\work", "C:\\Users\\alex"), "C:/Users/alex/notes.md");
    assert.equal(resolve("~\\notes.md", "C:\\Users\\alex\\repo"), null);
  }
  assert.equal(resolveLocalFileHref("~/my%20shot.png#L3C4", "/tmp", "/home/alex"), "/home/alex/my shot.png");
  assert.equal(resolveLocalFileHref("./shot.png", "/tmp", "/home/alex"), "/tmp/shot.png");
  assert.equal(resolveLocalFilePath("~/x#1:2", "/repo", "/home/alex"), "/home/alex/x#1:2");
});

test("bare source locations resolve relative to cwd before scheme checks", () => {
  for (const suffix of [":10", ":42:7", ":10-20", ":10:2-20:5"]) {
    assert.equal(resolveLocalFileHref(`app.ts${suffix}`, "/repo"), "/repo/app.ts");
  }
});

test("shell drive paths follow a Windows drive cwd, including cross-drive and roots", () => {
  for (const cwd of ["D:/work", String.raw`D:\work`]) {
    for (const prefix of ["/d", "/mnt/d", "/cygdrive/d"]) {
      for (const resolve of [resolveLocalFilePath, resolveLocalFileHref]) {
        assert.equal(resolve(`${prefix}/src/a.ts`, cwd), "D:/src/a.ts");
        assert.equal(resolve(prefix, cwd), "D:/");
        assert.equal(resolve(`${prefix}/`, cwd), "D:/");
      }
      const href = `${prefix}/report.pdf#page=12`;
      assert.equal(resolveLocalFileHref(href, cwd), "D:/report.pdf");
      assert.equal(pdfPageFromHref(href), 12);
    }
    assert.equal(resolveLocalFilePath("/c/Users/a.txt", cwd), "C:/Users/a.txt");
    assert.equal(resolveLocalFileHref("/mnt/c/a.txt", cwd), "C:/a.txt");
    assert.equal(resolveLocalFilePath("//server/share/a.txt", cwd), "//server/share/a.txt");
    assert.equal(resolveLocalFileHref(String.raw`\\server\share\a.txt`, cwd), "//server/share/a.txt");
  }
  for (const resolve of [resolveLocalFilePath, resolveLocalFileHref]) {
    for (const value of ["/d/work/a.ts", "/mnt/d/a.ts", "/cygdrive/d/a.ts"]) {
      assert.equal(resolve(value, "/home/me"), value);
    }
  }
  assert.equal(resolveLocalFileHref("/d/a.ts", String.raw`\\server\share`), "/d/a.ts");
});


test("opens local files for plain, Command, and Ctrl left clicks", () => {
  const click = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  assert.equal(shouldOpenLocalFileInApp(click), true);
  assert.equal(shouldOpenLocalFileInApp({ ...click, metaKey: true }), true);
  assert.equal(shouldOpenLocalFileInApp({ ...click, ctrlKey: true }), true);
});

test("leaves secondary modified and non-left clicks to the browser", () => {
  const click = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  assert.equal(shouldOpenLocalFileInApp({ ...click, shiftKey: true }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, altKey: true }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, button: 1 }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, defaultPrevented: true }), false);
});

test("source locations support line ranges without changing raw file paths", () => {
  for (const suffix of [":12", ":12:3", ":12-18", ":12:3-18:9"]) {
    assert.equal(resolveLocalFileHref(`app.ts${suffix}`, "/repo"), "/repo/app.ts");
    assert.equal(resolveLocalFilePath(`app.ts${suffix}`, "/repo"), `/repo/app.ts${suffix}`);
  }
});

test("parent segments cannot escape Windows drive or UNC share roots", () => {
  for (const resolve of [resolveLocalFileHref, resolveLocalFilePath]) {
    assert.equal(resolve("C:/../notes.txt"), "C:/notes.txt");
    assert.equal(resolve("C:/a/../../../notes.txt"), "C:/notes.txt");
    assert.equal(resolve("../../../notes.txt", "C:/work"), "C:/notes.txt");
    assert.equal(resolve(String.raw`\\server\share\..\..\notes.txt`), "//server/share/notes.txt");
    assert.equal(resolve("../../../notes.txt", String.raw`\\server\share\work`), "//server/share/notes.txt");
  }
  assert.equal(resolveLocalFilePath("C:/.."), "C:/");
  assert.equal(resolveLocalFilePath("//server/share/.."), "//server/share");
  assert.equal(resolveLocalFilePath("../../../notes.txt", "relative"), "../../notes.txt");
});

for (const [name, input, expected] of [
  ["resolves absolute markdown file links and strips line suffixes",
    "/home/me/project/components/MarkdownBody.tsx:36",
    "/home/me/project/components/MarkdownBody.tsx",
  ],
  ["resolves absolute file links outside cwd", "/home/me/.codex/config.toml:12", "/home/me/.codex/config.toml"],
  ["resolves relative markdown file links against cwd", "components/AppShell.tsx#L42", "/home/me/project/components/AppShell.tsx"],
]) {
  test(name, () => assert.equal( resolveLocalFileHref( input, "/home/me/project"), expected, ));
}

test("resolves relative links outside the base directory", () => {
  assert.equal( resolveLocalFileHref("../outside.md", "/home/me/project"), "/home/me/outside.md");
  assert.equal( resolveLocalFileHref("../file.js", "/home/me/project/docs/nested"), "/home/me/project/docs/file.js");
});

test("does not treat app or external URLs as file links", () => {
  assert.equal(resolveLocalFileHref("/api/files/home/me/project/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("https://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("ftp://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("//example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("C:weekly notes.md", "C:/workspace"), null);
});

test("decodes file URL paths once after parsing URL delimiters", () => {
  for (const [href, expected] of [
    ["file:///home/me/project/C%23/report.html", "/home/me/project/C#/report.html"],
    ["file:///home/me/project/report%3F.html", "/home/me/project/report?.html"],
    ["file:///home/me/project/report%2520.html", "/home/me/project/report%20.html"],
    ["file:///home/me/project/report%20one.html?raw=1#L10", "/home/me/project/report one.html"],
    ["file:///C:/Users/me/C%23/report%2520.html", "C:/Users/me/C#/report%20.html"],
    ["file://server/share/C%23/report%2520.html", "//server/share/C#/report%20.html"],
  ]) {
    assert.equal(resolveLocalFileHref(href, "/home/me/project"), expected, href);
  }
});

test("resolves local hrefs with spaces and preserves PDF page selectors", () => {
  for (const [href, path, page] of [
    ["/repo/Project%20Reports/weekly%20notes.md:12:3", "/repo/Project Reports/weekly notes.md", null],
    ["file:///repo/Project%20Reports/report%23final.pdf#page=12", "/repo/Project Reports/report#final.pdf", 12],
    ["file:///C:/Project%20Reports/report%2520%20copy.pdf#page=12", "C:/Project Reports/report%20 copy.pdf", 12],
    ["C:/Project Reports/weekly notes.md:12:3", "C:/Project Reports/weekly notes.md", null],
  ]) {
    assert.equal(resolveLocalFileHref(href, "/workspace"), path, href);
    assert.equal(pdfPageFromHref(href), page, href);
  }
});

test("resolves Windows file URLs without a synthetic leading slash", () => {
  assert.equal(
    resolveLocalFileHref("file:///C:/Users/me/project/file.txt:10", "C:/Users/me/project"),
    "C:/Users/me/project/file.txt",
  );
});

test("resolves UNC file URLs and backslash UNC paths", () => {
  assert.equal(
    resolveLocalFileHref("file://server/share/project/file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
  assert.equal(
    resolveLocalFileHref("\\\\server\\share\\project\\file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
});

test("a #page= selector survives the href-to-path resolution", () => {
  const href = "/repo/report.pdf#page=12";
  // The path resolution strips the fragment (it is not part of the path)...
  assert.equal(resolveLocalFileHref(href, "/repo"), "/repo/report.pdf");
  // ...and the page must be recoverable separately, or the viewer opens page 1.
  assert.equal(pdfPageFromHref(href), 12);
});

test("pdfPageFromHref accepts only a positive integer page selector", () => {
  assert.equal(pdfPageFromHref("a.pdf#page=1"), 1);
  // Fragment keys are case-sensitive in the PDF spec; only lowercase `page` counts.
  assert.equal(pdfPageFromHref("a.pdf#PAGE=7"), null);
  assert.equal(pdfPageFromHref("a.pdf#page=0"), null);
  assert.equal(pdfPageFromHref("a.pdf#page=-3"), null);
  assert.equal(pdfPageFromHref("a.pdf#page=abc"), null);
  // A PDF fragment carries parameters, so read them as such.
  assert.equal(pdfPageFromHref("a.pdf#page=12&zoom=100"), 12);
  assert.equal(pdfPageFromHref("a.pdf#zoom=100&page=12"), 12);
  assert.equal(pdfPageFromHref("a.pdf#page=12&view=FitH"), 12);
  assert.equal(pdfPageFromHref("a.pdf#page=1.5"), null);
  assert.equal(pdfPageFromHref("a.pdf#page="), null);
  // Other fragments are not page selectors and must stay untouched.
  assert.equal(pdfPageFromHref("a.ts#L42"), null);
  assert.equal(pdfPageFromHref("a.md#section"), null);
  assert.equal(pdfPageFromHref("a.pdf"), null);
  assert.equal(pdfPageFromHref(undefined), null);
});

// file-tree-expansion
const { FILE_TREE_EXPANSION_STORAGE_KEY: KEY, MAX_REMEMBERED_FILE_TREE_CWDS, readExpandedPaths, rememberExpandedPaths } =
  await jiti.import("./file-tree-expansion.ts");

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)) };
}

test("each cwd gets back its own open folders; collapsing everything forgets that cwd", () => {
  const storage = memoryStorage();
  rememberExpandedPaths("/work/a", ["/work/a/src", "/work/a/src/lib"], storage);
  rememberExpandedPaths("/work/b", ["/work/b/docs"], storage);
  assert.deepEqual(readExpandedPaths("/work/a", storage), ["/work/a/src", "/work/a/src/lib"]);
  assert.deepEqual(readExpandedPaths("/work/b", storage), ["/work/b/docs"]);
  assert.deepEqual(readExpandedPaths("/work/c", storage), []);
  rememberExpandedPaths("/work/b", [], storage);
  assert.deepEqual(readExpandedPaths("/work/b", storage), []);
  assert.deepEqual(readExpandedPaths("/work/a", storage), ["/work/a/src", "/work/a/src/lib"]);
});

test("keeps at most 20 cwds, dropping the least recently used; a visit counts as use", () => {
  const storage = memoryStorage();
  for (let i = 0; i < MAX_REMEMBERED_FILE_TREE_CWDS; i++) rememberExpandedPaths(`/p/${i}`, [`/p/${i}/x`], storage);
  // Going back to the oldest project (which re-records it) makes it the newest.
  rememberExpandedPaths("/p/0", readExpandedPaths("/p/0", storage), storage);
  rememberExpandedPaths("/p/new", ["/p/new/y"], storage);
  const kept = JSON.parse(storage.getItem(KEY)).map((entry) => entry.cwd);
  assert.equal(kept.length, MAX_REMEMBERED_FILE_TREE_CWDS);
  assert.equal(kept[0], "/p/new");
  assert.ok(kept.includes("/p/0"));
  assert.ok(!kept.includes("/p/1"));
  assert.deepEqual(readExpandedPaths("/p/1", storage), []);
});

test("missing, malformed or refusing storage reads as nothing open and never throws", () => {
  assert.deepEqual(readExpandedPaths("/a", undefined), []);
  assert.deepEqual(readExpandedPaths("/a", memoryStorage({ [KEY]: "{broken" })), []);
  assert.deepEqual(readExpandedPaths("/a", memoryStorage({ [KEY]: '{"/a":["x"]}' })), []);
  assert.deepEqual(readExpandedPaths("/a", memoryStorage({ [KEY]: '[{"cwd":"/a","paths":[1]}]' })), []);
  const refusing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
  assert.deepEqual(readExpandedPaths("/a", refusing), []);
  assert.doesNotThrow(() => rememberExpandedPaths("/a", ["/a/b"], refusing));
  // A malformed entry is skipped; valid entries beside it still restore.
  const mixed = memoryStorage({ [KEY]: '[{"cwd":"/x"},{"cwd":"/a","paths":["/a/b"]}]' });
  assert.deepEqual(readExpandedPaths("/a", mixed), ["/a/b"]);
});

// file-types
const {
  getFileExt, getFileLanguage, getImageMime, getAudioMime, getVideoMime, getDocumentMime, isFilePreviewPath,
  isAudioPath, isDocumentPreviewPath, isImagePath, isVideoPath, documentPreviewKind,
} = await import("./file-types.ts");

test("type maps ignore inherited properties and require a real extension", () => {
  for (const ext of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    for (const mime of [getImageMime, getAudioMime, getVideoMime, getDocumentMime]) assert.equal(mime(`file.${ext}`), null);
    assert.equal(getFileLanguage(`file.${ext}`), "text");
  }
  for (const ext of ["png", "mp3", "mp4", "pdf", "docx", "md", "html", "ts"]) {
    for (const name of [ext, `.${ext}`, `/dir.name/${ext}`, `C:\\dir.name\\.${ext}`]) {
      assert.equal(getFileExt(name), "");
      for (const mime of [getImageMime, getAudioMime, getVideoMime, getDocumentMime]) assert.equal(mime(name), null);
      assert.equal(isFilePreviewPath(name), false);
      assert.equal(getFileLanguage(name), "text");
    }
  }
  assert.equal(getFileExt(".hidden.png"), "png");
  assert.equal(getImageMime(".hidden.png"), "image/png");
  assert.equal(getFileLanguage("Dockerfile"), "dockerfile");
  assert.equal(getFileLanguage(".env"), "bash");
  assert.equal(getFileLanguage(".gitignore"), "bash");
});

test("detects image, audio, and document preview paths", () => {
  assert.equal(getImageMime("/tmp/screenshot.PNG"), "image/png");
  assert.equal(getAudioMime("C:\\Users\\me\\voice.OPUS"), "audio/ogg");
  assert.equal(getDocumentMime("/tmp/report.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(isImagePath("/tmp/screenshot.PNG"), true);
  assert.equal(isAudioPath("C:\\Users\\me\\voice.OPUS"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.pdf"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.txt"), false);
});

test("detects markdown and html preview paths", () => {
  assert.equal(isFilePreviewPath("/tmp/README.MD"), true);
  assert.equal(isFilePreviewPath("C:\\Users\\me\\page.HTML"), true);
  assert.equal(isFilePreviewPath("/tmp/notes.mdx"), true);
  assert.equal(isFilePreviewPath("/tmp/main.ts"), false);
});

test("detects video preview paths and treats webm as video", () => {
  assert.equal(getVideoMime("/tmp/clip.MP4"), "video/mp4");
  assert.equal(getVideoMime("C:\\Users\\me\\recording.webm"), "video/webm");
  assert.equal(getVideoMime("/tmp/movie.mov"), "video/quicktime");
  assert.equal(getVideoMime("/tmp/notes.txt"), null);
  assert.equal(isVideoPath("/tmp/clip.mp4"), true);
  assert.equal(isVideoPath("/tmp/song.mp3"), false);
  assert.equal(getAudioMime("/tmp/recording.webm"), null);
  assert.equal(getAudioMime("/tmp/voice.weba"), "audio/webm");
});

test("extracts extensions from mixed path styles", () => {
  assert.equal(getFileExt("/tmp/archive.tar.gz"), "gz");
  assert.equal(getFileExt("C:\\Users\\me\\photo.AVIF"), "avif");
  assert.equal(documentPreviewKind("/tmp/manual.PDF"), "pdf");
  assert.equal(documentPreviewKind("/tmp/manual.md"), null);
});

test("PDF reads have only the script-free application/pdf MIME used by the navigation exception", () => {
  assert.equal(getImageMime("/tmp/paper.PDF"), null);
  assert.equal(getAudioMime("/tmp/paper.PDF"), null);
  assert.equal(getVideoMime("/tmp/paper.PDF"), null);
  assert.equal(getDocumentMime("/tmp/paper.PDF"), "application/pdf");
});

// file-viewer-state
const { defaultWrapLines, resolveInitialFileDisplayMode } = await jiti.import("./file-viewer-state.ts");

test("a restored display mode wins over a stale open hint", () => {
  const state = { displayMode: "source", wrapLines: true, scrollTop: 80, scrollLeft: 0 };
  assert.equal(resolveInitialFileDisplayMode(state, "diff"), "source");
});

test("the open hint is used only before viewer state has been saved", () => {
  assert.equal(resolveInitialFileDisplayMode(undefined, "diff"), "diff");
  assert.equal(resolveInitialFileDisplayMode(), "source");
  assert.equal(resolveInitialFileDisplayMode(undefined, "preview"), "preview");
});

test("prose files wrap by default; code and logs do not", () => {
  for (const path of ["/a/README.md", "/a/notes.TXT", "/a/doc.mdx", "/a/guide.rst", "C:\\a\\spec.adoc"]) assert.equal(defaultWrapLines(path), true, path);
  for (const path of ["/a/app.ts", "/a/server.log", "/a/data.json", "/a/Makefile"]) assert.equal(defaultWrapLines(path), false, path);
});

// directory-browser
async function directoryBrowserLoadSubject() { return jiti.import("./directory-browser.ts"); }

test("lists directories and directory symlinks without returning files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pi-web-browse-"));
  try {
    await mkdir(path.join(root, "project"));
    await writeFile(path.join(root, "notes.txt"), "test", "utf8");
    await symlink(path.join(root, "project"), path.join(root, "linked-project"));
    const { listDirectories } = await directoryBrowserLoadSubject();
    const directories = await listDirectories(root);
    assert.deepEqual(directories.map((entry) => entry.name), ["linked-project", "project"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pasted directory quotes are stripped before home expansion, without shell expansion", async () => {
  const { normalizeDirectory } = await directoryBrowserLoadSubject();
  assert.equal(normalizeDirectory('"~"'), homedir());
  assert.equal(normalizeDirectory("'~/my project'"), path.join(homedir(), "my project"));
  assert.equal(normalizeDirectory('"$HOME/my project"'), path.resolve("$HOME/my project"));
  assert.equal(normalizeDirectory("'~/project\""), path.resolve("'~/project\""));
});

async function browseDirectory(directory) {
  // Reload the route so its named fs imports see the current mock.
  const { GET } = await makeJiti(import.meta.url, { moduleCache: false }).import("../app/api/cwd/browse/route.ts");
  const nextUrl = new URL("http://localhost/api/cwd/browse");
  nextUrl.searchParams.set("path", directory);
  return readJson(await GET({ nextUrl }));
}

test("cwd browse accepts quoted paths, skips broken links and distinguishes files from missing paths", async (t) => {
  const root = makeTempDir(t);
  const file = path.join(root, "file");
  await writeFile(file, "");
  if (process.platform !== "win32") await symlink(path.join(root, "missing"), path.join(root, "broken"));
  const [status, body] = await browseDirectory('"' + root + '"');
  assert.equal(status, 200);
  assert.deepEqual(body.directories, []);
  assert.equal((await browseDirectory(file))[0], 400);
  assert.equal((await browseDirectory(path.join(file, "child")))[0], 404);
  assert.equal((await browseDirectory(path.join(root, "missing")))[0], 404);
});

for (const method of ["realpath", "stat", "readdir"]) {
  for (const code of ["EACCES", "EPERM"]) {
    test(`cwd browse answers 403 for ${code} from ${method}`, async (t) => {
      t.mock.method(fs, method, async () => { throw Object.assign(new Error("private path"), { code }); });
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
      assert.deepEqual(await browseDirectory(process.cwd()), [403, { error: "Permission denied" }]);
    });
  }
}

test("lists dot folders after the others", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pi-web-browse-"));
  try {
    for (const name of [".cache", "work", ".agents", "docs"]) await mkdir(path.join(root, name));
    const { listDirectories } = await directoryBrowserLoadSubject();
    assert.deepEqual((await listDirectories(root)).map((entry) => entry.name), ["docs", "work", ".agents", ".cache"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("expands home-relative paths and rejects missing directories", async () => {
  const {
    getBrowseStartDirectory,
    normalizeDirectory,
    resolveDirectory,
    shouldShowWindowsDrivePicker,
  } = await directoryBrowserLoadSubject();
  assert.equal(getBrowseStartDirectory(), homedir());
  assert.equal(getBrowseStartDirectory("/project"), "/project");
  assert.equal(shouldShowWindowsDrivePicker(undefined, "win32"), true);
  assert.equal(shouldShowWindowsDrivePicker(undefined, "darwin"), false);
  assert.equal(shouldShowWindowsDrivePicker(undefined, "linux"), false);
  assert.equal(shouldShowWindowsDrivePicker("C:\\Projects", "win32"), false);
  assert.equal(normalizeDirectory("~/project"), path.join(homedir(), "project"));
  await assert.rejects(resolveDirectory(path.join(tmpdir(), `pi-web-missing-${Date.now()}`)));
});

test("on Windows, ~\\ starts at the home folder like ~/ (#1979)", async () => {
  const { isHomeRelative, normalizeDirectory } = await directoryBrowserLoadSubject();
  assert.equal(isHomeRelative("~\\project", "win32"), true);
  assert.equal(isHomeRelative("~/project", "win32"), true);
  assert.equal(isHomeRelative("~/project", "linux"), true);
  // A POSIX file name may hold a backslash: `~\project` is a relative path there.
  assert.equal(isHomeRelative("~\\project", "linux"), false);
  assert.equal(isHomeRelative("~project", "win32"), false);
  if (process.platform === "win32") assert.equal(normalizeDirectory("~\\project"), path.join(homedir(), "project"));
});

test("builds every Windows drive-letter candidate", async () => {
  const { getWindowsDriveCandidates } = await directoryBrowserLoadSubject();
  const drives = getWindowsDriveCandidates();
  assert.equal(drives.length, 26);
  assert.deepEqual(drives[0], { name: "A:", path: "A:\\" });
  assert.deepEqual(drives.at(-1), { name: "Z:", path: "Z:\\" });
});

test("finds parent directories across POSIX and Windows paths", async () => {
  const { getParentDirectory } = await directoryBrowserLoadSubject();
  assert.equal(getParentDirectory("/Users/alex/project"), "/Users/alex");
  assert.equal(getParentDirectory("/"), null);
  assert.equal(getParentDirectory("C:\\Users\\Alex\\project"), "C:\\Users\\Alex");
  assert.equal(getParentDirectory("C:\\"), null);
});

// edit-preview
test("pending edits accept SDK argument normalization, never partial pairs", () => {
  const pair = { oldText: "old", newText: "new" };
  for (const edits of [[pair], pair, JSON.stringify(pair), JSON.stringify([pair])]) {
    const files = editPreview({ path: "a.ts", edits });
    assert.equal(files[0].rows[0].left.text, "old");
    assert.equal(files[0].rows[0].right.text, "new");
    assert.equal(files[0].rows[0].left.lineNo, null);
  }
  assert.equal(editPreview({ path: "f", ...pair })[0].rows.length, 1);
  assert.equal(editPreview({ path: "f", edits: [pair], ...pair })[0].rows.length, 3);
  for (const input of [null, {}, { edits: [pair] }, { path: "f", edits: [] },
    { path: "f", edits: [{ oldText: "x" }] }, { path: "f", edits: [pair, {}] }, { path: "f", edits: "[broken" }]) {
    assert.equal(editPreview(input), null);
  }
});

test("preview caps rows and width, splits CRLF, and separates edits without invented line numbers", () => {
  const files = editPreview({ path: "f", edits: [{ oldText: "a\r\nb\r\n", newText: "c" }, { oldText: "", newText: "d" }] });
  assert.deepEqual(files[0].rows.map((row) => row.type), ["line", "line", "hunk", "line"]);
  const rows = editPreview({ path: "f", oldText: "a\n".repeat(2000), newText: "x".repeat(3999) + "😀end" })[0].rows;
  assert.equal(rows.filter((row) => row.type === "line").length, 1000);
  assert.equal(rows.at(-1).skippedLines, null);
  assert.equal(rows[0].right.text, "x".repeat(3999) + "…");
  const emptyEdits = Array.from({ length: 10_000 }, () => ({ oldText: "", newText: "" }));
  const bounded = editPreview({ path: "f", edits: [...emptyEdits, { oldText: "a", newText: "b" }] });
  assert.equal(bounded[0].rows.length, 2);
});

// explorer-cwd
const { shouldAdoptSessionCwd } = await jiti.import("./explorer-cwd.ts");

const main = "/repo", feature = "/repo-worktrees/feature";
const worktrees = [main, feature].map((path) => ({ path }));
for (const [name, sessionCwd, selectedCwd, expected, options] of [
  ["adopts the first cwd", main, null, true],
  ["keeps explorer still in the same live worktree", main, main, false, { worktrees }],
  ["moves explorer from the main checkout to a live worktree", feature, main, true, { worktrees }],
  ["moves explorer back to the main checkout", main, feature, true, { worktrees }],
  ["moves across projects despite current worktrees", "/another-repo", main, true,
    { sessionProjectKey: "/another-repo", selectedProjectKey: main, worktrees }],
  ["ignores a dead worktree path", "/repo-worktrees/deleted", main, false, { worktrees }],
  ["follows a different cwd outside worktree repos", "/notes", "/other", true, { worktrees: [] }],
  ["ignores an empty session cwd", "", main, false],
  ["ignores a missing session cwd", null, main, false],
]) test(name, () => assert.equal(shouldAdoptSessionCwd({ sessionCwd, selectedCwd, ...options }), expected));
