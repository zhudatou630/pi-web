import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { editPreview } from "./edit-preview.ts";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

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
async function loadSubject() {
  return import("./file-fuzzy.ts");
}

test("bounded ranking matches the stable full sort at every cutoff", async () => {
  const { filterFileEntries } = await loadSubject();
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

test("builds closed file mentions and quotes paths containing spaces", async () => {
  const { buildAtMentionText, buildFileAtMentionsText } = await loadSubject();

  assert.equal(buildAtMentionText("notes/todo.md", false), "@notes/todo.md ");
  assert.equal(buildAtMentionText("project files/design brief.md", false), "@\"project files/design brief.md\" ");
  assert.equal(
    buildFileAtMentionsText(["notes/todo.md", "project files/design brief.md"]),
    "@notes/todo.md @\"project files/design brief.md\" ",
  );
});

test("ranks extensions and word-start abbreviations while rejecting scattered path letters", async () => {
  const { filterFileEntries, buildEntriesFromFiles } = await loadSubject();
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
test("source ranges ignore columns and URL selectors", async () => {
  const { lineRangeFromHref } = await fileLinksLoadSubject();
  for (const [href, start, end] of [["README.md:10", 10, 10], ["src/app.ts:42:7", 42, 42], ["src/app.ts:10-20", 10, 20], ["file:///app.ts%3A3:1-8:2#x", 3, 8]]) {
    assert.deepEqual(lineRangeFromHref(href), { start, end });
  }
  for (const href of [undefined, "x.pdf#page=3", "a.md?x=:1", "a.ts:0", "a.ts:3-1", "a.ts:9007199254740992"]) assert.equal(lineRangeFromHref(href), undefined);
});

test("line fragments are decoded, whole, and secondary to path ranges", async () => {
  const { lineRangeFromHref } = await fileLinksLoadSubject();
  for (const [href, start, end] of [
    ["file:///abs/a.ts#L12", 12, 12], ["file:///abs/a.ts#L12-L34", 12, 34], ["a.ts#L12-34", 12, 34],
    ["a.ts#l5", 5, 5], ["a.ts#%4C5", 5, 5], ["a.ts:3#L5", 3, 3],
  ]) assert.deepEqual(lineRangeFromHref(href), { start, end }, href);
  for (const fragment of ["L0", "L10-L5", "section-1", "page=3", "L5#extra"]) {
    assert.equal(lineRangeFromHref("a.ts#" + fragment), undefined, fragment);
  }
});

test("bare source locations resolve relative to cwd before scheme checks", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();
  for (const suffix of [":10", ":42:7", ":10-20", ":10:2-20:5"]) {
    assert.equal(resolveLocalFileHref(`app.ts${suffix}`, "/repo"), "/repo/app.ts");
  }
});

test("shell drive paths follow a Windows drive cwd, including cross-drive and roots", async () => {
  const { resolveLocalFilePath, resolveLocalFileHref, pdfPageFromHref } = await fileLinksLoadSubject();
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

async function fileLinksLoadSubject() {
  return import("./file-links.ts");
}

test("opens local files for plain, Command, and Ctrl left clicks", async () => {
  const { shouldOpenLocalFileInApp } = await fileLinksLoadSubject();
  const click = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

  assert.equal(shouldOpenLocalFileInApp(click), true);
  assert.equal(shouldOpenLocalFileInApp({ ...click, metaKey: true }), true);
  assert.equal(shouldOpenLocalFileInApp({ ...click, ctrlKey: true }), true);
});

test("leaves secondary modified and non-left clicks to the browser", async () => {
  const { shouldOpenLocalFileInApp } = await fileLinksLoadSubject();
  const click = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

  assert.equal(shouldOpenLocalFileInApp({ ...click, shiftKey: true }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, altKey: true }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, button: 1 }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, defaultPrevented: true }), false);
});

test("source locations support line ranges without changing raw file paths", async () => {
  const { resolveLocalFileHref, resolveLocalFilePath } = await fileLinksLoadSubject();
  for (const suffix of [":12", ":12:3", ":12-18", ":12:3-18:9"]) {
    assert.equal(resolveLocalFileHref(`app.ts${suffix}`, "/repo"), "/repo/app.ts");
    assert.equal(resolveLocalFilePath(`app.ts${suffix}`, "/repo"), `/repo/app.ts${suffix}`);
  }
});

test("parent segments cannot escape Windows drive or UNC share roots", async () => {
  const { resolveLocalFileHref, resolveLocalFilePath } = await fileLinksLoadSubject();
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

test("resolves absolute markdown file links and strips line suffixes", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal(
    resolveLocalFileHref( "/home/me/project/components/MarkdownBody.tsx:36", "/home/me/project"),
    "/home/me/project/components/MarkdownBody.tsx",
  );
});

test("resolves absolute file links outside cwd", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal( resolveLocalFileHref( "/home/me/.codex/config.toml:12", "/home/me/project"), "/home/me/.codex/config.toml");
});

test("resolves relative markdown file links against cwd", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal(
    resolveLocalFileHref("components/AppShell.tsx#L42", "/home/me/project"),
    "/home/me/project/components/AppShell.tsx",
  );
});

test("resolves relative links outside the base directory", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal( resolveLocalFileHref("../outside.md", "/home/me/project"), "/home/me/outside.md");
  assert.equal( resolveLocalFileHref("../file.js", "/home/me/project/docs/nested"), "/home/me/project/docs/file.js");
});

test("does not treat app or external URLs as file links", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal(resolveLocalFileHref("/api/files/home/me/project/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("https://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("ftp://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("//example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("C:weekly notes.md", "C:/workspace"), null);
});

test("decodes file URL paths once after parsing URL delimiters", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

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

test("resolves local hrefs with spaces and preserves PDF page selectors", async () => {
  const { resolveLocalFileHref, pdfPageFromHref } = await fileLinksLoadSubject();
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

test("resolves Windows file URLs without a synthetic leading slash", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal(
    resolveLocalFileHref("file:///C:/Users/me/project/file.txt:10", "C:/Users/me/project"),
    "C:/Users/me/project/file.txt",
  );
});

test("resolves UNC file URLs and backslash UNC paths", async () => {
  const { resolveLocalFileHref } = await fileLinksLoadSubject();

  assert.equal(
    resolveLocalFileHref("file://server/share/project/file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
  assert.equal(
    resolveLocalFileHref("\\\\server\\share\\project\\file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
});

test("a #page= selector survives the href-to-path resolution", async () => {
  const { resolveLocalFileHref, pdfPageFromHref } = await fileLinksLoadSubject();
  const href = "/repo/report.pdf#page=12";
  // The path resolution strips the fragment (it is not part of the path)...
  assert.equal(resolveLocalFileHref(href, "/repo"), "/repo/report.pdf");
  // ...and the page must be recoverable separately, or the viewer opens page 1.
  assert.equal(pdfPageFromHref(href), 12);
});

test("pdfPageFromHref accepts only a positive integer page selector", async () => {
  const { pdfPageFromHref } = await fileLinksLoadSubject();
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
async function fileTypesLoadSubject() {
  return import("./file-types.ts");
}

test("type maps ignore inherited properties and require a real extension", async () => {
  const { getFileExt, getFileLanguage, getImageMime, getAudioMime, getVideoMime, getDocumentMime, isFilePreviewPath } = await fileTypesLoadSubject();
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

test("detects image, audio, and document preview paths", async () => {
  const {
    getAudioMime,
    getDocumentMime,
    getImageMime,
    isAudioPath,
    isDocumentPreviewPath,
    isImagePath,
  } = await fileTypesLoadSubject();

  assert.equal(getImageMime("/tmp/screenshot.PNG"), "image/png");
  assert.equal(getAudioMime("C:\\Users\\me\\voice.OPUS"), "audio/ogg");
  assert.equal(getDocumentMime("/tmp/report.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(isImagePath("/tmp/screenshot.PNG"), true);
  assert.equal(isAudioPath("C:\\Users\\me\\voice.OPUS"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.pdf"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.txt"), false);
});

test("detects markdown and html preview paths", async () => {
  const { isFilePreviewPath } = await fileTypesLoadSubject();

  assert.equal(isFilePreviewPath("/tmp/README.MD"), true);
  assert.equal(isFilePreviewPath("C:\\Users\\me\\page.HTML"), true);
  assert.equal(isFilePreviewPath("/tmp/notes.mdx"), true);
  assert.equal(isFilePreviewPath("/tmp/main.ts"), false);
});

test("detects video preview paths and treats webm as video", async () => {
  const { getAudioMime, getVideoMime, isVideoPath } = await fileTypesLoadSubject();

  assert.equal(getVideoMime("/tmp/clip.MP4"), "video/mp4");
  assert.equal(getVideoMime("C:\\Users\\me\\recording.webm"), "video/webm");
  assert.equal(getVideoMime("/tmp/movie.mov"), "video/quicktime");
  assert.equal(getVideoMime("/tmp/notes.txt"), null);
  assert.equal(isVideoPath("/tmp/clip.mp4"), true);
  assert.equal(isVideoPath("/tmp/song.mp3"), false);
  assert.equal(getAudioMime("/tmp/recording.webm"), null);
  assert.equal(getAudioMime("/tmp/voice.weba"), "audio/webm");
});

test("extracts extensions from mixed path styles", async () => {
  const { documentPreviewKind, getFileExt } = await fileTypesLoadSubject();

  assert.equal(getFileExt("/tmp/archive.tar.gz"), "gz");
  assert.equal(getFileExt("C:\\Users\\me\\photo.AVIF"), "avif");
  assert.equal(documentPreviewKind("/tmp/manual.PDF"), "pdf");
  assert.equal(documentPreviewKind("/tmp/manual.md"), null);
});

test("PDF reads have only the script-free application/pdf MIME used by the navigation exception", async () => {
  const { getAudioMime, getDocumentMime, getImageMime, getVideoMime } = await fileTypesLoadSubject();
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
async function directoryBrowserLoadSubject() {
  return import("./directory-browser.ts");
}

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

const main = { path: "/repo" };
const feature = { path: "/repo-worktrees/feature" };
const worktrees = [main, feature];

test("adopts the first cwd when explorer has no folder yet", () => {
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: "/repo", selectedCwd: null }), true);
});

test("keeps explorer still for another session in the same live worktree", () => {
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: "/repo", selectedCwd: "/repo", worktrees, }), false);
});

test("moves explorer when the session lives in a different live worktree", () => {
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: feature.path, selectedCwd: main.path, worktrees, }), true);
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: main.path, selectedCwd: feature.path, worktrees, }), true);
});

test("moves explorer across projects even when the current project has worktrees", () => {
  assert.equal(shouldAdoptSessionCwd({
    sessionCwd: "/another-repo",
    selectedCwd: main.path,
    sessionProjectKey: "/another-repo",
    selectedProjectKey: "/repo",
    worktrees,
  }), true);
});

test("ignores a dead worktree path instead of yanking explorer off the live checkout", () => {
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: "/repo-worktrees/deleted", selectedCwd: "/repo", worktrees, }), false);
});

test("follows a different cwd when the project is not a worktree repo", () => {
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: "/notes", selectedCwd: "/other", worktrees: [], }), true);
});

test("does not adopt a missing session cwd", () => {
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: "", selectedCwd: "/repo" }), false);
  assert.equal(shouldAdoptSessionCwd({ sessionCwd: null, selectedCwd: "/repo" }), false);
});
