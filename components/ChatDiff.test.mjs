import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { refractor } from "refractor/core";
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { parseUnifiedPatch, unifiedDiffRows } = await jiti.import("../lib/patch.ts");
const { parseApplyPatch } = await jiti.import("../lib/apply-patch.ts");
const { loadPrismLanguages } = await jiti.import("../lib/prism-languages.ts");
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { SplitDiffFiles, ToolCallBlock } = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

test("chat diffs mark distant hunks without changing file-panel hunk headers", () => {
  const files = parseUnifiedPatch("@@ -1,2 +1,3 @@\n-a\n-b\n+A\n+B\n+C\n@@ -10 +11 @@\n keep");
  const hunks = files[0].rows.filter(r => r.type === "hunk");
  assert.equal(hunks[0].skippedLines, undefined);
  assert.equal(hunks[1].skippedLines, 7);
  assert.equal(hunks[1].text, "@@ -10 +11 @@");
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SplitDiffFiles, { files })));
  assert.match(html, /7 unchanged lines/);
  assert.match(html, /data-chat-diff-layout="split"/);
  const lines = unifiedDiffRows(files[0].rows).filter(r => r.type === "line").map(r => [r.cell.text, r.cell.lineNo, r.oldLineNo, r.newLineNo]);
  assert.deepEqual(lines, [
    ["a", 1, 1, null],
    ["b", 2, 2, null],
    ["A", 1, null, 1],
    ["B", 2, null, 2],
    ["C", 3, null, 3],
    ["keep", 11, 10, 11],
  ]);

  // Unified layout renders dual old/new line number gutters matching FileViewer.
  const unifiedHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SplitDiffFiles, { files, defaultSplit: false })));
  assert.match(unifiedHtml, /data-chat-diff-layout="unified"/);
  assert.match(unifiedHtml, />10<\/span><span[^>]*>11<\/span>/);
  assert.match(unifiedHtml, />1<\/span><span[^>]*><\/span><span[^>]*>-<\/span>/);
  assert.match(unifiedHtml, /><\/span><span[^>]*>1<\/span><span[^>]*>\+<\/span>/);

  // Large contiguous change blocks do not overflow the call stack in unifiedDiffRows.
  const many = Array.from({ length: 150_000 }, (_, i) => ({
    type: "line",
    left: { type: "empty", text: "", lineNo: null },
    right: { type: "added", text: `x${i}`, lineNo: i + 1 },
  }));
  assert.equal(unifiedDiffRows(many).length, 150_000);
});

test("contiguous, zero-count, mismatched and new-file hunks keep honest gap counts", () => {
  for (const [headers, expected] of [
    [["@@ -5,0 +6 @@\n+x", "@@ -6 +7 @@\n y"], undefined],
    [["@@ -5,0 +6 @@\n+x", "@@ -10 +11 @@\n y"], 4],
    [["@@ -1 +1 @@\n x", "@@ -9 +10 @@\n y"], null],
  ]) {
    const rows = parseUnifiedPatch(headers.join("\n"))[0].rows;
    assert.equal(rows.filter(r => r.type === "hunk")[1].skippedLines, expected);
  }
  const files = parseUnifiedPatch("--- a\n+++ a\n@@ -1 +1 @@\n a\n--- b\n+++ b\n@@ -10 +10 @@\n b");
  assert.equal(files[1].rows[0].skippedLines, undefined);
});

test("V4A anchors mark unknown gaps and do not fabricate line numbers", () => {
  const files = parseApplyPatch("*** Begin Patch\n*** Update File: a\n@@ first\n-old\n+new\n@@ later\n keep\n*** End Patch");
  assert.deepEqual(files[0].rows.filter(r => r.type === "hunk").map(r => r.skippedLines), [undefined, null]);
  assert.ok(unifiedDiffRows(files[0].rows).filter(r => r.type === "line").every(r => r.cell.lineNo === null));
});

test("multi-file diffs highlight with just the grammars for the changed files", async () => {
  const files = parseUnifiedPatch([
    "--- a/demo.ts", "+++ b/demo.ts", "@@ -1 +1 @@", "-const x = 1;", "+const x = 2;",
    "--- a/demo.py", "+++ b/demo.py", "@@ -1 +1 @@", "-return 1", "+return 2",
  ].join("\n"));
  const render = () => renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SplitDiffFiles, { files })));
  await loadPrismLanguages(["typescript"]);
  assert.doesNotMatch(render(), /class="token"/, "the Python grammar has not loaded yet");
  await loadPrismLanguages(["typescript", "python"]);
  const html = render();
  assert.match(html, /class="token"[^>]*>const<\/span>/);
  assert.match(html, /class="token"[^>]*>return<\/span>/);
  assert.equal(refractor.registered("rust"), false);
});

test("step diffs match FileViewer modern gutter, syntax highlighting and container-width split", async () => {
  await loadPrismLanguages(["typescript"]);
  const files = parseUnifiedPatch("@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;\n export { newVal };");
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SplitDiffFiles, { files, fallbackPath: "app/demo.ts" })));
  // Syntax highlighting uses lightCodeTheme tokens via fallbackPath when headers omit paths.
  assert.match(html, /<span class="token" style="color:#cf222e">const<\/span>/);
  // Modern gutter: tabular-nums on var(--bg), left accent bars, no tinted bg-panel gutter strip.
  assert.match(html, /font-variant-numeric:tabular-nums/);
  assert.match(html, /box-shadow:inset 3px 0 0 var\(--danger\)/);
  assert.match(html, /box-shadow:inset 3px 0 0 var\(--success\)/);
  assert.doesNotMatch(html, /width:42px/);

  // Line-numberless diffs (e.g. V4A apply_patch) omit empty gutters and keep the accent bar on the row.
  const noLineFiles = parseApplyPatch("*** Begin Patch\n*** Update File: demo.ts\n@@\n-const a = 1;\n+const b = 2;\n*** End Patch");
  const noLineHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SplitDiffFiles, { files: noLineFiles.map((f) => ({ oldPath: f.path, newPath: f.path, rows: f.rows })) })));
  assert.doesNotMatch(noLineHtml, /font-variant-numeric:tabular-nums/);
  assert.match(noLineHtml, /box-shadow:inset 3px 0 0 var\(--success\)/);

  // Oversized diffs fall back to plain text instead of tokenizing every line.
  const hugeRows = Array.from({ length: 1001 }, (_, i) => ({
    type: "line",
    left: { type: "empty", text: "", lineNo: null },
    right: { type: "added", text: `const x${i} = ${i};`, lineNo: i + 1 },
  }));
  const hugeHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SplitDiffFiles, { files: [{ newPath: "big.ts", rows: hugeRows }] })));
  assert.doesNotMatch(hugeHtml, /class="token"/);
  assert.match(hugeHtml, /const x0 = 0;/);

  // Headerless diff fallback (PatchTextView) also syntax-highlights via fallbackPath.
  const block = { type: "toolCall", toolCallId: "patch-text", toolName: "edit", input: { path: "app/demo.ts" } };
  const result = { role: "toolResult", toolCallId: "patch-text", content: [{ type: "text", text: "ok" }], details: { diff: "-const oldVal = 1;\n+const newVal = 2;" }, isError: false };
  const fallbackHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ToolCallBlock, { block, result, defaultExpanded: true })));
  assert.match(fallbackHtml, /<span class="token" style="color:#cf222e">const<\/span>/);

  // No-newline markers stay visible and distinguish adding vs removing a trailing newline in both layouts.
  const addNlFiles = parseUnifiedPatch("--- a/f.txt\n+++ b/f.txt\n@@ -1,1 +1,1 @@\n-x\n\\ No newline at end of file\n+x\n");
  const dropNlFiles = parseUnifiedPatch("--- a/f.txt\n+++ b/f.txt\n@@ -1,1 +1,1 @@\n-x\n+x\n\\ No newline at end of file\n");
  for (const defaultSplit of [true, false]) {
    const addHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(SplitDiffFiles, { files: addNlFiles, defaultSplit })));
    const dropHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(SplitDiffFiles, { files: dropNlFiles, defaultSplit })));
    assert.match(addHtml, /No newline at end of file/);
    assert.match(dropHtml, /No newline at end of file/);
    assert.notEqual(addHtml, dropHtml);
    assert.match(addHtml, /data-diff-note-side="old"/);
    assert.match(dropHtml, /data-diff-note-side="new"/);
  }

  // Split threshold matches FileViewer's 720 px container width.
  const source = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
  assert.match(source, /const DIFF_SPLIT_MIN_WIDTH = 720;/);
  assert.match(source, /setWide\(box\.offsetWidth >= DIFF_SPLIT_MIN_WIDTH\)/);
});
