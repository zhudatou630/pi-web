import assert from "node:assert/strict";
import test from "node:test";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bodyWithoutRepeatedTitle, formatFrontmatterValue, getFrontmatterTitle, parseFrontmatter, splitMarkdownMetadata } from "./frontmatter.ts";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// text-chunk-reader
const { readTextChunks } = await jiti.import("./text-chunk-reader.ts");

// A file served in 3-byte chunks; `versions` gives the version per read call.
function fakeFile(text, versions = []) {
  const offsets = [];
  const readAt = async (offset) => {
    offsets.push(offset);
    const nextOffset = Math.min(offset + 3, text.length);
    return { content: text.slice(offset, nextOffset), nextOffset, truncated: nextOffset < text.length, version: versions[offsets.length - 1] ?? "v1" };
  };
  return { readAt, offsets };
}
const current = () => true;

test("reads up to minBytes and returns one chunk", async () => {
  const file = fakeFile("abcdefghij");
  const result = await readTextChunks(file.readAt, { startOffset: 0, version: null, minBytes: 5, isCurrent: current });
  assert.equal(result.kind, "loaded");
  assert.equal(result.append, false);
  assert.equal(result.chunk.content, "abcdef");
  assert.equal(result.chunk.nextOffset, 6);
  assert.equal(result.chunk.truncated, true);
  assert.deepEqual(file.offsets, [0, 3]);
});

test("appends to the end on the shown version", async () => {
  const file = fakeFile("abcdefghij");
  const result = await readTextChunks(file.readAt, { startOffset: 3, version: "v1", minBytes: Infinity, isCurrent: current });
  assert.equal(result.append, true);
  assert.equal(result.chunk.content, "defghij");
  assert.equal(result.chunk.truncated, false);
});

test("line reveal reads only through the complete target line, recounting after a restart", async () => {
  for (const version of ["v1", "v2"]) {
    const file = fakeFile("ab\nlong\ncd\nef");
    const result = await readTextChunks(file.readAt, { startOffset: 3, version, lines: { completed: 1, target: 2 }, minBytes: Infinity, isCurrent: current });
    assert.deepEqual(file.offsets, version === "v1" ? [3, 6] : [3, 0, 3, 6]);
    assert.equal(result.chunk.nextOffset, 9);
  }
});

test("a changed file restarts from 0 and replaces instead of appending", async () => {
  const file = fakeFile("abcdefghij", ["v2", "v2", "v2", "v2", "v2"]);
  const result = await readTextChunks(file.readAt, { startOffset: 3, version: "v1", minBytes: 6, isCurrent: current });
  assert.equal(result.append, false);
  assert.equal(result.chunk.content, "abcdef");
  assert.deepEqual(file.offsets, [3, 0, 3]);
});

test("a file that keeps changing yields the consistent prefix", async () => {
  const file = fakeFile("abcdefghij", ["a", "b", "c", "d", "e", "f", "g", "h"]);
  const result = await readTextChunks(file.readAt, { startOffset: 0, version: null, minBytes: Infinity, isCurrent: current });
  assert.equal(result.kind, "loaded");
  assert.equal(result.chunk.content, "abc");
  assert.equal(result.chunk.version, "g");
});

test("stops on a chunk that does not advance", async () => {
  const readAt = async () => ({ content: "", nextOffset: 0, truncated: true, version: "v1" });
  const result = await readTextChunks(readAt, { startOffset: 0, version: null, minBytes: Infinity, isCurrent: current });
  assert.equal(result.kind, "loaded");
});

test("errors and superseded requests publish nothing", async () => {
  const failing = async () => ({ error: "boom" });
  assert.deepEqual(await readTextChunks(failing, { startOffset: 0, version: null, minBytes: 1, isCurrent: current }), { kind: "error", error: "boom" });
  const file = fakeFile("abcdef");
  assert.deepEqual(await readTextChunks(file.readAt, { startOffset: 0, version: null, minBytes: 1, isCurrent: () => false }), { kind: "superseded" });
});

// text-edit
const { encodeEditedText, sha256Hex, textEditBlock, textEditInfo } = await jiti.import("./text-edit.ts");

const bytes = (value) => Buffer.from(value, "utf8");

test("UTF-8 text with one kind of line break is editable", () => {
  assert.equal(textEditBlock(bytes("")), null);
  assert.equal(textEditBlock(bytes("a\nb\n")), null);
  assert.equal(textEditBlock(bytes("a\r\nb\r\n")), null);
  assert.equal(textEditBlock(bytes("﻿key: 值\n")), null);
  const info = textEditInfo(bytes("a\n"));
  assert.deepEqual(info, { editable: true, sha256: sha256Hex(bytes("a\n")) });
});

test("text that would not round-trip is not editable", () => {
  assert.equal(textEditBlock(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), "encoding");
  assert.equal(textEditBlock(Buffer.from([0xff, 0xfe, 0x61, 0x00])), "encoding");
  assert.equal(textEditBlock(bytes("a\r\nb\n")), "lineEndings");
  assert.equal(textEditBlock(bytes("a\rb")), "lineEndings");
  assert.deepEqual(textEditInfo(bytes("a\rb")), { editable: false, reason: "lineEndings" });
});

test("a save keeps the file's BOM and line breaks", () => {
  assert.equal(encodeEditedText("x\ny\n", bytes("a\nb\n")).toString("utf8"), "x\ny\n");
  assert.equal(encodeEditedText("x\ny", bytes("a\r\nb")).toString("utf8"), "x\r\ny");
  assert.equal(encodeEditedText("x\n", bytes("﻿a\n")).toString("utf8"), "﻿x\n");
  // A file without line breaks has no style to keep: LF.
  assert.equal(encodeEditedText("x\ny", bytes("a")).toString("utf8"), "x\ny");
});

test("a save refuses CR in the text and a file that stopped being editable", () => {
  for (const text of ["x\r\n", "x\0", "\ud800"]) {
    assert.throws(() => encodeEditedText(text, bytes("a\n")), { status: 400 });
  }
  assert.throws(() => encodeEditedText("x\n", bytes("a\r\nb\n")), (error) => error.status === 409);
});

// text-editor
const { detectIndentUnit, editableText, indentEdit, prepareTextareaEdit } = await jiti.import("./text-editor.ts");

function apply(value, edit) { return value.slice(0, edit.start) + edit.text + value.slice(edit.end); }

test("the editor starts from the text without a BOM and with LF", () => {
  assert.equal(editableText("\uFEFFa\r\nb\r\n"), "a\nb\n");
  assert.equal(editableText("a\nb"), "a\nb");
});

test("the indent unit follows the file", () => {
  assert.equal(detectIndentUnit("a:\n  b: 1\n    c: 2\n"), "  ");
  assert.equal(detectIndentUnit("def f():\n    return 1\n"), "    ");
  assert.equal(detectIndentUnit("all:\n\tmake x\n\tmake y\n"), "\t");
  // A one-space run is alignment, not indentation.
  assert.equal(detectIndentUnit("/**\n * doc\n */\nfunction f() {\n    return 1;\n}\n"), "    ");
  assert.equal(detectIndentUnit("plain\ntext\n"), "  ");
});

test("multi-line edits escape HTML and leave shared trailing newlines untouched", () => {
  const value = "<x>\n&amp;\n\n\nnext";
  const edit = indentEdit(value, 0, value.indexOf("next"), "  ", false);
  const prepared = prepareTextareaEdit(value, edit);
  assert.deepEqual(prepared, { start: 0, end: value.indexOf("\n\n"),
    text: "  <x>\n  &amp;", html: "  &lt;x>\n  &amp;amp;" });
  assert.equal(apply(value, prepared), "  <x>\n  &amp;\n\n\nnext");
});

test("Safari gets plain text for a new trailing LF; empty edits only delete a nonempty range", () => {
  const value = "  a\n  ";
  const edit = indentEdit(value, 0, value.length, "  ", true);
  assert.deepEqual(prepareTextareaEdit(value, edit), { start: 0, end: 6, text: "a\n", html: null });
  assert.deepEqual(prepareTextareaEdit("  ", indentEdit("  ", 0, 2, "  ", true)),
    { start: 0, end: 2, text: "", html: null });
  assert.equal(prepareTextareaEdit("x\n", { start: 1, end: 2, text: "\n" }), null);
});

test("Tab within a line replaces the selection with the unit", () => {
  const edit = indentEdit("ab", 1, 1, "  ", false);
  assert.equal(apply("ab", edit), "a  b");
  assert.deepEqual([edit.selectionStart, edit.selectionEnd], [3, 3]);
  assert.equal(apply("abc", indentEdit("abc", 1, 2, "\t", false)), "a\tc");
});

test("Tab over several lines indents each, skipping empty ones", () => {
  const value = "a\n\nb\nc";
  const edit = indentEdit(value, 0, 4, "  ", false);
  assert.equal(apply(value, edit), "  a\n\n  b\nc");
  assert.deepEqual([edit.selectionStart, edit.selectionEnd], [2, 8]);
});

test("a selection that ends at a line start leaves that line out", () => {
  const value = "a\nb\nc";
  assert.equal(apply(value, indentEdit(value, 0, 4, "  ", false)), "  a\n  b\nc");
});

test("Shift+Tab outdents the caret's line or the selected lines", () => {
  const value = "    a\n  b\nc";
  const one = indentEdit(value, 5, 5, "  ", true);
  assert.equal(apply(value, one), "  a\n  b\nc");
  assert.deepEqual([one.selectionStart, one.selectionEnd], [3, 3]);
  assert.equal(apply(value, indentEdit(value, 0, value.length, "  ", true)), "  a\nb\nc");
  assert.equal(apply("\tx", indentEdit("\tx", 1, 1, "  ", true)), "x");
  assert.equal(indentEdit("x\ny", 0, 3, "  ", true), null);
  const partial = indentEdit("a\n  b", 0, 3, "  ", true);
  assert.deepEqual([partial.selectionStart, partial.selectionEnd], [0, 2]);
});

// text-preview
const { TEXT_PREVIEW_MAX_BYTES } = await jiti.import("./file-types.ts");
const { readTextPreviewChunk } = await jiti.import("./text-preview.ts");

test("BOM-marked UTF-16 LE and BE keep byte offsets and whole surrogate pairs", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-web-text-preview-utf16-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const endian of ["le", "be"]) {
    for (const content of ["你好 😀 tail", "a".repeat(TEXT_PREVIEW_MAX_BYTES / 2 - 2) + "😀\uFEFF尾部", ""]) {
      const bytes = Buffer.from("\uFEFF" + content, "utf16le");
      if (endian === "be") bytes.swap16();
      const filePath = path.join(directory, `${endian}.txt`);
      writeFileSync(filePath, bytes);
      let offset = 0;
      let decoded = "";
      do {
        const chunk = readTextPreviewChunk(filePath, bytes.length, offset);
        assert.ok(chunk.nextOffset > offset);
        assert.equal(chunk.nextOffset % 2, 0);
        assert.doesNotMatch(chunk.content, /[\uD800-\uDBFF]$/u);
        decoded += chunk.content;
        offset = chunk.nextOffset;
        if (!chunk.truncated) break;
      } while (offset < bytes.length);
      assert.equal(offset, bytes.length);
      assert.equal(decoded, content);
    }
  }
});

test("an odd trailing UTF-16 byte cannot stall pagination", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-web-text-preview-utf16-odd-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "odd.txt");
  const bytes = Buffer.concat([Buffer.from("\uFEFFtext", "utf16le"), Buffer.from([0x61])]);
  writeFileSync(filePath, bytes);
  const chunk = readTextPreviewChunk(filePath, bytes.length, 0);
  assert.equal(chunk.content, "text\uFFFD");
  assert.equal(chunk.nextOffset, bytes.length);
  assert.equal(chunk.truncated, false);
});

test("reads large text in contiguous UTF-8 chunks", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-web-text-preview-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "large.txt");
  const content = "a".repeat(TEXT_PREVIEW_MAX_BYTES - 1) + "😀tail";
  writeFileSync(filePath, content);
  const size = statSync(filePath).size;

  const first = readTextPreviewChunk(filePath, size, 0);
  const second = readTextPreviewChunk(filePath, size, first.nextOffset);

  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, TEXT_PREVIEW_MAX_BYTES - 1);
  assert.equal(second.truncated, false);
  assert.equal(first.content + second.content, content);
  assert.equal(second.nextOffset, size);
});

test("invalid UTF-8 cannot stall pagination", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-web-text-preview-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "binary.txt");
  writeFileSync(filePath, Buffer.alloc(TEXT_PREVIEW_MAX_BYTES + 1, 0x80));
  const chunk = readTextPreviewChunk(filePath, TEXT_PREVIEW_MAX_BYTES + 1, 0);
  assert.equal(chunk.nextOffset, TEXT_PREVIEW_MAX_BYTES);
  assert.equal(chunk.truncated, true);
});

// frontmatter
describe("parseFrontmatter", () => {
  it("accepts the common fence variants (BOM, trailing spaces, line endings)", () => {
    const cases = [
      "---\ntitle: Demo\n---\nbody",
      "\uFEFF---\ntitle: Demo\n---\nbody",
      "---   \ntitle: Demo\n---\t\nbody",
      "---\r\ntitle: Demo\r\n---\r\nbody",
      "---\rtitle: Demo\r---\rbody",
    ];
    for (const markdown of cases) {
      assert.deepEqual(parseFrontmatter(markdown), { data: { title: "Demo" }, rest: "body", });
    }
  });
  it("removes an empty or malformed fenced block from the returned body", () => {
    assert.deepEqual(parseFrontmatter("---\n---\nbody"), { data: null, rest: "body" });
    assert.deepEqual(parseFrontmatter("---\n[invalid\n---\nbody"), { data: null, rest: "body", });
  });
  it("leaves documents without a leading frontmatter block untouched", () => {
    const markdown = "body\n---\ntitle: Not frontmatter\n---";
    assert.deepEqual(parseFrontmatter(markdown), { data: null, rest: markdown });
  });
});

describe("splitMarkdownMetadata", () => {
  it("splits off a mapping or an empty block as metadata", () => {
    assert.deepEqual(splitMarkdownMetadata("---\ntitle: Demo\n---\nbody"), { data: { title: "Demo" }, body: "body" });
    assert.deepEqual(splitMarkdownMetadata("---\n---\nbody"), { data: null, body: "body" });
  });
  it("preserves numeric spelling only in Markdown previews", () => {
    const markdown = "---\nversion: 1.10\nissue: 0042\nref: 4172e38\nids: [1871234567890123456, 3]\nserver: { port: 8080, api: 1.0 }\ndraft: true\nreviewer: null\n---\nbody";
    const { data, body } = splitMarkdownMetadata(markdown);
    assert.equal(body, "body");
    assert.deepEqual(data, {
      version: "1.10", issue: "0042", ref: "4172e38", ids: ["1871234567890123456", 3],
      server: { port: 8080, api: "1.0" }, draft: true, reviewer: null,
    });
    assert.equal(formatFrontmatterValue(data.server), '{"port":8080,"api":"1.0"}');
    const config = parseFrontmatter(markdown).data;
    assert.deepEqual([config.version, config.issue, config.ref], [1.1, 42, 4172e38]);
  });
  it("keeps any other leading block in the body (#2011)", () => {
    for (const markdown of [
      "---\n\n## Hidden\n\ntext\n\n---\n\nrest",
      "---\n[invalid\n---\nbody",
      "---\n- a\n- b\n---\nbody",
      "body\n---\ntitle: Not frontmatter\n---",
    ]) {
      assert.deepEqual(splitMarkdownMetadata(markdown), { data: null, body: markdown });
    }
  });
});

describe("frontmatter value formatting", () => {
  it("does not recurse forever through YAML aliases", () => {
    const { data } = parseFrontmatter("---\nloop: &loop\n  - *loop\n---\n");
    assert.ok(data);
    assert.equal(formatFrontmatterValue(data.loop), "[Circular]");
  });
  it("uses scalar titles and leaves structured titles for the metadata rows", () => {
    assert.equal(getFrontmatterTitle("  Demo  "), "Demo");
    assert.equal(getFrontmatterTitle(1984), "1984");
    assert.equal(getFrontmatterTitle(false), "false");
    assert.equal(getFrontmatterTitle(["Demo"]), null);
  });
});

describe("bodyWithoutRepeatedTitle", () => {
  it("drops only a first heading that repeats the title", () => {
    const skill = "---\nname: web-search\n---\n\n# Web Search\n\nUse it.\n";
    assert.equal(bodyWithoutRepeatedTitle(skill, "web-search"), "Use it.");
    assert.equal(bodyWithoutRepeatedTitle("## web-search ##\nUse it.", "web-search"), "Use it.");
    assert.equal(bodyWithoutRepeatedTitle("# Web Search Guide\nUse it.", "web-search"), "# Web Search Guide\nUse it.");
    assert.equal(bodyWithoutRepeatedTitle("Intro\n# web-search", "web-search"), "Intro\n# web-search");
  });
});

// quoted-selection
const { buildQuotedPrompt, splitQuotedPrompt } = await jiti.import("./quoted-selection.ts");

test("quotes round-trip as leading <quote> blocks with their source entry", () => {
  const text = buildQuotedPrompt([{ text: "\nfirst line\nsecond line ", source: "a1b2c3d4" }, { text: "other" }], " why? ");
  assert.equal(text, "<quote source=\"a1b2c3d4\">\nfirst line\nsecond line\n</quote>\n\n<quote>\nother\n</quote>\n\nwhy?");
  assert.deepEqual(splitQuotedPrompt(text), {
    quotes: [{ text: "first line\nsecond line", source: "a1b2c3d4" }, { text: "other" }],
    message: "why?",
  });
});

test("a quote alone and plain text both parse", () => {
  assert.deepEqual(splitQuotedPrompt(buildQuotedPrompt([{ text: "a" }], "")), { quotes: [{ text: "a" }], message: "" });
  assert.deepEqual(splitQuotedPrompt("hi <quote>\nx\n</quote>"), { quotes: [], message: "hi <quote>\nx\n</quote>" });
  assert.equal(buildQuotedPrompt([], "hi"), "hi");
});

test("quote text and source cannot break the block", () => {
  assert.deepEqual(splitQuotedPrompt(buildQuotedPrompt([{ text: "a </quote> b", source: "x\" y" }], "q")), {
    quotes: [{ text: "a </ quote> b" }],
    message: "q",
  });
});

test("a quote is located across text nodes by its first line", async () => {
  const { findQuoteInSegments } = await jiti.import("./quoted-selection.ts");
  assert.deepEqual(findQuoteInSegments(["Hello ", "wor", "ld again"], "world\nnext block"), { start: [1, 0], end: [2, 2] });
  assert.deepEqual(findQuoteInSegments(["abc"], "abc"), { start: [0, 0], end: [0, 3] });
  assert.equal(findQuoteInSegments(["abc"], "zzz"), null);
});

test("file excerpts keep their path, line range and indentation", () => {
  const quote = { text: "\n    indented()\n  next\n\n", file: "dir/a \"b\".ts", lines: "10-11" };
  const text = buildQuotedPrompt([quote], "explain");
  assert.equal(text, "<quote file=\"dir/a &quot;b&quot;.ts\" lines=\"10-11\">\n    indented()\n  next\n</quote>\n\nexplain");
  assert.deepEqual(splitQuotedPrompt(text).quotes, [{ text: "    indented()\n  next", file: "dir/a \"b\".ts", lines: "10-11" }]);
});

// selection-toolbar
const { anchorFromRects, placeSelectionToolbar } = await jiti.import("./selection-toolbar.ts");

const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
const bounds = { top: 40, bottom: 840, left: 100, right: 900 };
const toolbar = { width: 200, height: 28 };

test("one line: centered over the selected words", () => {
  const words = rect(300, 400, 400, 420);
  assert.deepEqual(anchorFromRects([words], words), { x: 350, top: 400, bottom: 420 });
});

test("several lines: anchored to the first line, from the selection start to the line end", () => {
  const first = rect(500, 400, 880, 420);
  const anchor = anchorFromRects([first, rect(120, 420, 880, 440), rect(120, 440, 300, 460)], rect(120, 400, 880, 460));
  assert.deepEqual(anchor, { x: 690, top: 400, bottom: 460 });
});

test("skips empty line boxes and returns null for an empty range", () => {
  assert.equal(anchorFromRects([], rect(0, 0, 0, 0)), null);
  const words = rect(300, 400, 400, 420);
  assert.equal(anchorFromRects([rect(0, 0, 0, 0), words], words).x, 350);
});

test("goes above the first line, flips below the last when there is no room", () => {
  const anchor = { x: 500, top: 400, bottom: 460 };
  assert.deepEqual(placeSelectionToolbar(anchor, toolbar, bounds), { top: 366, left: 400, side: "above" });
  const nearTop = { x: 500, top: 60, bottom: 120 };
  assert.deepEqual(placeSelectionToolbar(nearTop, toolbar, bounds), { top: 126, left: 400, side: "below" });
});

test("touch prefers below; a kept side grows away from the text", () => {
  const anchor = { x: 500, top: 400, bottom: 460 };
  assert.equal(placeSelectionToolbar(anchor, toolbar, bounds, { preferBelow: true }).side, "below");
  const grown = placeSelectionToolbar(anchor, { width: 420, height: 160 }, bounds, { side: "above" });
  assert.equal(grown.top + 160, 394);
});

test("stays inside the bounds horizontally and vertically", () => {
  assert.equal(placeSelectionToolbar({ x: 110, top: 400, bottom: 420 }, toolbar, bounds).left, 108);
  assert.equal(placeSelectionToolbar({ x: 890, top: 400, bottom: 420 }, toolbar, bounds).left, 692);
  // A long selection running past both edges: the toolbar stays on screen.
  const top = placeSelectionToolbar({ x: 500, top: 20, bottom: 2000 }, toolbar, bounds).top;
  assert.ok(top >= 48 && top + 28 <= 832);
});

// apply-patch
{
const { parseApplyPatch, applyPatchPaths } = await makeJiti(import.meta.url, { moduleCache: false }).import("./apply-patch.ts");

// `N` marks a real line number; V4A has none, so cells must report null.
function flat(file) {
  return file.rows.map((r) => r.type === "hunk"
    ? `@@ ${r.text}`
    : `${r.left.type === "empty" ? "_" : r.left.type[0]}${r.left.type === "empty" ? "" : r.left.lineNo === null ? "-" : r.left.lineNo}|${r.right.type === "empty" ? "_" : r.right.type[0]}${r.right.type === "empty" ? "" : r.right.lineNo === null ? "-" : r.right.lineNo}|${r.left.text}~${r.right.text}`);
}

test("update: context, removal and addition with no invented line numbers", () => {
  const files = parseApplyPatch(`*** Begin Patch\n*** Update File: src/a.ts\n@@\n context\n-removed\n+added\n*** End Patch`);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "src/a.ts");
  assert.equal(files[0].operation, "update");
  assert.deepEqual(flat(files[0]), [ "@@ @@", "c-|c-|context~context", "r-|a-|removed~added", ]);
  // V4A hunks carry no line numbers, so the number column must stay blank rather
  // than count patch rows and imply a file position.
  for (const row of files[0].rows) {
    if (row.type !== "line") continue;
    assert.equal(row.left.lineNo, null);
    assert.equal(row.right.lineNo, null);
  }
});

test("add: body lines follow the marker without a @@ header", () => {
  const files = parseApplyPatch(`*** Begin Patch\n*** Add File: new.ts\n+one\n+two\n*** End Patch`);
  assert.equal(files[0].operation, "add");
  assert.deepEqual(flat(files[0]), ["_|a-|~one", "_|a-|~two"]);
});

test("delete: removed lines with no right side", () => {
  const files = parseApplyPatch(`*** Begin Patch\n*** Delete File: gone.ts\n-line\n*** End Patch`);
  assert.equal(files[0].operation, "delete");
  assert.deepEqual(flat(files[0]), ["r-|_|line~"]);
});

test("move target is recorded and preferred for the changed-file list", () => {
  const patch = `*** Begin Patch\n*** Update File: a/old.md\n*** Move to: a/new.md\n@@\n-x\n+y\n*** End Patch`;
  const files = parseApplyPatch(patch);
  assert.equal(files[0].path, "a/old.md");
  assert.equal(files[0].moveTo, "a/new.md");
  assert.deepEqual(applyPatchPaths(patch), ["a/new.md"]);
});

test("multiple files in one patch stay separate", () => {
  const files = parseApplyPatch(`*** Begin Patch
*** Update File: a.ts
@@
-a
+b
*** Add File: b.ts
+c
*** Delete File: d.ts
-d
*** End Patch`);
  assert.deepEqual(files.map((f) => [f.path, f.operation]), [["a.ts", "update"], ["b.ts", "add"], ["d.ts", "delete"]]);
  assert.deepEqual(applyPatchPaths(`*** Begin Patch
*** Update File: a.ts
@@
-a
+b
*** Add File: b.ts
+c
*** End Patch`), ["a.ts", "b.ts"]);
});

test("a non-V4A document is refused so callers can show raw input", () => {
  assert.equal(parseApplyPatch("just some text"), null);
  assert.equal(parseApplyPatch(""), null);
  assert.deepEqual(applyPatchPaths("not a patch"), []);
});

test("a partial (still streaming) patch does not lose what arrived", () => {
  const files = parseApplyPatch(`*** Begin Patch\n*** Update File: src/a.ts\n@@\n+partial`);
  assert.equal(files.length, 1);
  assert.deepEqual(flat(files[0]), ["@@ @@", "_|a-|~partial"]);
});

test("a real context line (leading space) is kept while bare blanks are not rows", () => {
  const files = parseApplyPatch(`*** Begin Patch\n*** Update File: a.ts\n@@\n first\n@@\n-x\n+y\n*** End Patch`);
  assert.deepEqual(flat(files[0])[1], "c-|c-|first~first");
});
}
