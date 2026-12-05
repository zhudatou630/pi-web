import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// === text-chunk-reader.test.mjs ===
{
const jiti = createJiti(import.meta.url);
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
}

// === text-edit.test.mjs ===
{
const jiti = createJiti(import.meta.url);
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
}

// === text-editor.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { detectIndentUnit, editableText, indentEdit } = await jiti.import("./text-editor.ts");

function apply(value, edit) {
  return value.slice(0, edit.start) + edit.text + value.slice(edit.end);
}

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
}

// === text-preview.test.mjs ===
{
const jiti = createJiti(import.meta.url);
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
}
