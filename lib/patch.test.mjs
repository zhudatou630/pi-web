import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./patch.ts");
}

test("parses paired changes into split diff rows", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  const files = parseUnifiedPatch(`--- a/demo.ts
+++ b/demo.ts
@@ -10,3 +10,3 @@
 const keep = true;
-const value = "old";
+const value = "new";
 done();
`);

  assert.equal(files?.length, 1);
  assert.equal(files?.[0].oldPath, "demo.ts");
  assert.equal(files?.[0].newPath, "demo.ts");
  assert.deepEqual(files?.[0].rows.filter((row) => row.type === "line"), [
    {
      type: "line",
      left: { lineNo: 10, text: "const keep = true;", type: "context" },
      right: { lineNo: 10, text: "const keep = true;", type: "context" },
    },
    {
      type: "line",
      left: { lineNo: 11, text: 'const value = "old";', type: "removed" },
      right: { lineNo: 11, text: 'const value = "new";', type: "added" },
    },
    {
      type: "line",
      left: { lineNo: 12, text: "done();", type: "context" },
      right: { lineNo: 12, text: "done();", type: "context" },
    },
  ]);
});

test("pads one-sided additions and removes timestamp suffixes from file paths", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  const files = parseUnifiedPatch(`--- a/demo.ts\t2026-01-01
+++ b/demo.ts\t2026-01-02
@@ -1,1 +1,2 @@
 first
+second
`);

  assert.equal(files?.[0].oldPath, "demo.ts");
  assert.equal(files?.[0].newPath, "demo.ts");
  assert.deepEqual(files?.[0].rows.at(-1), {
    type: "line",
    left: { lineNo: null, text: "", type: "empty" },
    right: { lineNo: 2, text: "second", type: "added" },
  });
});

test("treats in-hunk lines that look like file headers as content", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  // The added line's content starts with "++ " and the removed line's with
  // "-- ", so the raw diff lines are "+++ ..." and "--- ...". They must be
  // parsed as one file's added/removed content, not as new file headers.
  const files = parseUnifiedPatch(`--- a/notes.md
+++ b/notes.md
@@ -1,2 +1,2 @@
-- old bullet
++ new bullet
 tail
`);

  assert.equal(files?.length, 1);
  assert.equal(files?.[0].newPath, "notes.md");
  const lines = files?.[0].rows.filter((row) => row.type === "line");
  assert.deepEqual(lines?.[0], {
    type: "line",
    left: { lineNo: 1, text: "- old bullet", type: "removed" },
    right: { lineNo: 1, text: "+ new bullet", type: "added" },
  });
  assert.deepEqual(lines?.[1], {
    type: "line",
    left: { lineNo: 2, text: "tail", type: "context" },
    right: { lineNo: 2, text: "tail", type: "context" },
  });
});

test("parses multiple files, resuming header detection after each hunk", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  const files = parseUnifiedPatch(`--- a/one.ts
+++ b/one.ts
@@ -1 +1 @@
-a
+b
--- a/two.ts
+++ b/two.ts
@@ -1 +1 @@
-c
+d
`);

  assert.equal(files?.length, 2);
  assert.equal(files?.[0].newPath, "one.ts");
  assert.equal(files?.[1].newPath, "two.ts");
});

test("no-newline markers do not separate replacement pairs", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  const files = parseUnifiedPatch("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n");
  assert.deepEqual(files[0].rows.filter((row) => row.type === "line"), [{
    type: "line",
    left: { lineNo: 1, text: "old", type: "removed" },
    right: { lineNo: 1, text: "new", type: "added" },
  }]);
});

test("returns null for text without diff lines", async () => {
  const { parseUnifiedPatch } = await loadSubject();

  assert.equal(parseUnifiedPatch("not a patch"), null);
});

test("drops git's a/ and b/ only as a pair, and /dev/null always", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  const paths = (oldPath, newPath) => {
    const [file] = parseUnifiedPatch(`--- ${oldPath}\n+++ ${newPath}\n@@ -1 +1 @@\n-a\n+b\n`);
    return [file.oldPath, file.newPath];
  };
  assert.deepEqual(paths("a/b/a/x.ts", "b/a/b/x.ts"), ["b/a/x.ts", "a/b/x.ts"]);
  // pi's own edit patches carry real paths.
  assert.deepEqual(paths("a/foo.ts", "a/foo.ts"), ["a/foo.ts", "a/foo.ts"]);
  assert.deepEqual(paths("b/foo.ts", "b/foo.ts"), ["b/foo.ts", "b/foo.ts"]);
  assert.deepEqual(paths("src/a/y.ts", "src/b/y.ts"), ["src/a/y.ts", "src/b/y.ts"]);
  assert.deepEqual(paths("/dev/null", "b/added.ts"), [undefined, "added.ts"]);
  assert.deepEqual(paths("a/gone.ts\t2026-01-01", "/dev/null\t2026-01-02"), ["gone.ts", undefined]);
  assert.deepEqual(paths("/dev/null", "a/added.ts"), [undefined, "a/added.ts"]);

  const name = "\\344\\270\\255\\346\\226\\207.txt";
  assert.deepEqual(paths('"a/' + name + '"\t2026-01-01', '"b/' + name + '"'), ["中文.txt", "中文.txt"]);
  assert.deepEqual(paths('"a/' + name + '"', '"a/' + name + '"'), ["a/中文.txt", "a/中文.txt"]);
  assert.deepEqual(paths("/dev/null", '"b/é\\t\\"a\\"\\\\b.txt"'), [undefined, 'é\t"a"\\b.txt']);
  assert.deepEqual(paths('"a/x\\a\\b\\f\\n\\r\\v"', "/dev/null"), ["x\x07\b\f\n\r\v", undefined]);
  assert.deepEqual(paths('"a/\\\\344"', '"b/\\\\344"'), ["\\344", "\\344"]);
});

test("keeps blank context lines written without their leading space", async () => {
  const { parseUnifiedPatch } = await loadSubject();
  const lines = (patch) => parseUnifiedPatch(patch).map((file) => file.rows.filter((row) => row.type === "line"));
  const patch = "--- a/x\n+++ b/x\n@@ -2,5 +2,5 @@\n \n three\n \n-five\n+FIVE\n \n";
  const [rows] = lines(patch);
  assert.deepEqual(lines(patch.replace(/^ $/gm, "")), [rows]);
  assert.deepEqual(lines(patch.replace(/^ $/gm, "").replaceAll("\n", "\r\n")), [rows]);
  assert.deepEqual(rows.at(-1).right, { lineNo: 6, text: "", type: "context" });
  // Neither a separator between files nor the break ending a cut patch is a line.
  assert.deepEqual(lines("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n").map((file) => file.length), [1, 1]);
  assert.equal(lines("--- a/x\n+++ b/x\n@@ -1,9 +1,9 @@\n one\n")[0].length, 1);
});

test("a new or deleted file's diff is one-sided, an edit is not", async () => {
  const { isOneSidedDiff, parseUnifiedPatch } = await loadSubject();
  const oneSided = (patch) => isOneSidedDiff(parseUnifiedPatch(patch).flatMap((file) => file.rows));
  assert.equal(oneSided("--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline at end of file\n"), true);
  assert.equal(oneSided("--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n"), true);
  assert.equal(oneSided("--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n a\n+b\n"), false);
  assert.equal(oneSided("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n"), false);
});
