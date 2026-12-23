import assert from "node:assert/strict";
import test from "node:test";
import { isBlankAnsiLine, normalizeCustomPanelLines, resolveTuiCursorMarkers, splitReverseVideo, stripAnsi, wrapTerminalCells } from "./ansi.ts";

test("OSC hyperlinks leave only visible text with BEL or non-greedy ST terminators", () => {
  for (const end of ["\x07", "\x1b\\"]) {
    const link = `\x1b]8;;https://example.com${end}label\x1b]8;;${end}`;
    assert.equal(stripAnsi(`before ${link} middle ${link} after`), "before label middle label after");
    assert.deepEqual(normalizeCustomPanelLines([`│ ${link} │`]), [link]);
    assert.equal(stripAnsi(`\x1b]0;title${end}body\x1b[31mred\x1b[0m`), "bodyred");
  }
});

test("strips ANSI escape sequences", () => {
  assert.equal(stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
  assert.equal(stripAnsi("\x1b[?25l\x1b[2Kowner/repo@skill  12 installs\x1b[?25h"), "owner/repo@skill  12 installs");
  assert.equal(stripAnsi("answer\x1b_pi:c\x07"), "answer");
});

test("normalizes boxed custom panel lines while preserving ANSI codes", () => {
  const lines = ["┌──────┐", "│ \x1b[32mOK\x1b[0m   │", "└──────┘"];
  const normalized = normalizeCustomPanelLines(lines);
  assert.equal(normalized.length, 1);
  assert.equal(stripAnsi(normalized[0]), "OK");
  assert.match(normalized[0], /\x1b\[32m/);
});

test("pi fake cursors disappear in plain text and show reversed in custom panels", () => {
  const text = "> \x1b_pi:c\x07\x1b_pi:fc\x07中\x1b_pi:/fc\x07";
  assert.equal(stripAnsi(text), "> 中");
  assert.deepEqual(normalizeCustomPanelLines(["┌──────┐", `│ ${text} │`, "└──────┘"]), ["> \x1b[7m中\x1b[27m"]);
  assert.deepEqual(normalizeCustomPanelLines(["\x1b_pi:fc\x07 \x1b_pi:/fc\x07   "]), ["\x1b[7m \x1b[27m"]);
  for (const newline of ["\n", "\r\n", "\r"]) {
    assert.ok(stripAnsi(`cut\x1b_pi:fc${newline}body\x07 end`).includes("body"));
  }
  assert.equal(stripAnsi("a\x1b_pi:fc\x1b\\b"), "ab");
});

test("removes pi-tui cursor markers from custom panel output", () => {
  assert.deepEqual(normalizeCustomPanelLines(["> value\x1b_pi:c\x07"]), ["> value"]);
});

test("cursor markers resolve to reverse video, ending with a cut line", () => {
  assert.equal(resolveTuiCursorMarkers("a\x1b_pi:c\x07\x1b_pi:fc\x07b\x1b_pi:/fc\x07c"), "a\x1b[7mb\x1b[27mc");
  assert.equal(resolveTuiCursorMarkers("a\x1b_pi:fc\x1b\\b\x1b_pi:/fc\x1b\\c"), "a\x1b[7mb\x1b[27mc");
  for (const newline of ["\n", "\r\n"]) {
    assert.equal(resolveTuiCursorMarkers(`a\x1b_pi:fc\x07b${newline}next`), `a\x1b[7mb\x1b[27m${newline}next`);
  }
});

test("splits reverse video into runs with their colours on the other plane", () => {
  assert.deepEqual(splitReverseVideo("plain"), [{ text: "plain", reverse: false }]);
  assert.deepEqual(splitReverseVideo("\x1b[31mred\x1b[0m"), [{ text: "\x1b[31mred\x1b[0m", reverse: false }]);
  assert.deepEqual(splitReverseVideo("ab\x1b[7mc\x1b[27md"), [
    { text: "ab", reverse: false },
    { text: "\x1b[39;49mc", reverse: true },
    { text: "\x1b[39;49md", reverse: false },
  ]);
  assert.deepEqual(splitReverseVideo("\x1b[31;44mA\x1b[7mB\x1b[0mC"), [
    { text: "\x1b[31;44mA", reverse: false },
    { text: "\x1b[34;41mB", reverse: true },
    { text: "\x1b[0;39;49mC", reverse: false },
  ]);
  // Extended and bright colours keep their arguments; other attributes pass through.
  assert.deepEqual(splitReverseVideo("\x1b[1;7;38;5;196;102mX\x1b[27m"), [
    { text: "\x1b[1;92;48;5;196mX", reverse: true },
    { text: "\x1b[38;5;196;102m", reverse: false },
  ]);
  // `:` sub-parameters: `4:0` ends the underline without a reset, `38:2::r:g:b` is one colour.
  assert.deepEqual(splitReverseVideo("\x1b[7mA\x1b[4:0mB\x1b[27m"), [
    { text: "\x1b[39;49mA\x1b[4:0;39;49mB", reverse: true },
    { text: "\x1b[39;49m", reverse: false },
  ]);
  assert.deepEqual(splitReverseVideo("\x1b[7mA\x1b[38:2::255:0:0mB"), [
    { text: "\x1b[39;49mA\x1b[39;48;2;255;0;0mB", reverse: true },
  ]);
  assert.deepEqual(splitReverseVideo("\x1b[7m\x1b[48:5:240mC"), [{ text: "\x1b[39;49m\x1b[38;5;240;49mC", reverse: true }]);
  // A colour set while reversed lands on the other plane.
  assert.deepEqual(splitReverseVideo("\x1b[7m\x1b[32mG"), [{ text: "\x1b[39;49m\x1b[39;42mG", reverse: true }]);
});

test("painted spaces are not blank: panels keep padding rows and cursors at both ends", () => {
  for (const line of ["\x1b[44m  \x1b[0m", "\x1b[48;5;24m \x1b[49m", "\x1b[7m \x1b[27m", "\x1b_pi:fc\x07 \x1b_pi:/fc\x07"]) {
    assert.equal(isBlankAnsiLine(line), false, JSON.stringify(line));
  }
  for (const line of ["", "  ", "\x1b[2m  \x1b[0m", "\x1b[38;2;41;42;43m  ", "\x1b[41m\x1b[49m  ", "\x1b[7m\x1b[27m  "]) {
    assert.equal(isBlankAnsiLine(line), true, JSON.stringify(line));
  }
  const padding = "\x1b[48;5;24m      \x1b[49m";
  assert.deepEqual(normalizeCustomPanelLines(["", padding, "Name", "\x1b[7m \x1b[27m   ", "\x1b[2m  \x1b[22m"]),
    [padding, "Name", "\x1b[7m \x1b[27m"]);
});

test("terminal cells: wide characters and symbols are boxed, letters and tags are not", () => {
  assert.equal(wrapTerminalCells('<span class="ansi-green-fg">改 a</span>│√（'),
    '<span class="ansi-green-fg"><span class="ansi-cell-2">改</span> a</span>│<span class="ansi-cell-1">√</span><span class="ansi-cell-2">（</span>');
  assert.equal(wrapTerminalCells("👨‍👩‍👧"), '<span class="ansi-cell-2">👨‍👩‍👧</span>');
  for (const text of ["plain &amp; ascii", '<a href="https://example.com/中">x</a>', "مرحبا", "Größe", "Привет", "e\u0301", "──→"]) {
    assert.equal(wrapTerminalCells(text), text);
  }
});

test("terminal cells fall back to code points without Intl.Segmenter", async (t) => {
  const { Segmenter } = Intl;
  t.after(() => { Intl.Segmenter = Segmenter; });
  Intl.Segmenter = undefined;
  const fresh = await import("./ansi.ts?no-segmenter");
  assert.equal(fresh.wrapTerminalCells("a中"), 'a<span class="ansi-cell-2">中</span>');
});
