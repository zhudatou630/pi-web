import { eastAsianWidth } from "get-east-asian-width";

const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const ANSI_ESCAPE_AT_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/y;
// pi-tui APC markers are atomic and never span lines, even when a snapshot is cut short.
const TUI_CURSOR_MARKER_RE = /\x1B_pi:[^\x07\x1B\r\n]*(?:\x07|\x1B\\)/g;

// pi's TUI draws this span in reverse video when the terminal's own cursor is hidden, as on a page.
// A line cut after the cursor cell lost its end marker: the cursor then ends with the line.
const FAKE_CURSOR_RE = /\x1B_pi:fc(?:\x07|\x1B\\)([^\r\n]*?)(?:\x1B_pi:\/fc(?:\x07|\x1B\\)|$)/gm;

/** A component's lines as pi's TUI writes them: the fake cursor in reverse video, no markers. */
export function resolveTuiCursorMarkers(text: string): string {
  if (!text.includes("\x1B_pi:")) return text;
  return text.replace(FAKE_CURSOR_RE, "\x1B[7m$1\x1B[27m").replace(TUI_CURSOR_MARKER_RE, "");
}

export function stripAnsi(text: string): string {
  // Runs on every streamed chunk of a reply; almost all text has no ESC at all.
  if (!text.includes("\x1b")) return text;
  return text.replace(TUI_CURSOR_MARKER_RE, "").replace(ANSI_ESCAPE_RE, "");
}

const SGR_AT_RE = /\x1B\[([0-9;:]*)m/y;
const SGR_RE = /\x1B\[([0-9;:]*)m/g;

/**
 * An SGR sequence's parameters, one entry per attribute. An extended color keeps its arguments,
 * written with `;` (`38;5;n`, `38;2;r;g;b`, also from the `38:2::r:g:b` form); any other
 * attribute with `:` sub-parameters (`4:3`, a curly underline) stays one entry, as written.
 */
function sgrAttributes(params: string): string[] {
  const groups = params.split(";");
  const attributes: string[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.includes(":")) {
      const [code, mode, ...args] = group.split(":");
      if ((code === "38" || code === "48" || code === "58") && mode === "5") attributes.push(`${code};5;${args[0] ?? ""}`);
      else if ((code === "38" || code === "48" || code === "58") && mode === "2") attributes.push(`${code};2;${args.slice(-3).join(";")}`);
      else attributes.push(group);
      continue;
    }
    if ((group === "38" || group === "48" || group === "58") && (groups[i + 1] === "5" || groups[i + 1] === "2")) {
      const length = groups[i + 1] === "5" ? 3 : 5;
      attributes.push(groups.slice(i, i + length).join(";"));
      i += length - 1;
    } else {
      attributes.push(group === "" ? "0" : String(Number(group)));
    }
  }
  return attributes;
}

function isForeground(attribute: string): boolean {
  const code = Number(attribute.split(";")[0]);
  return (code >= 30 && code <= 38) || (code >= 90 && code <= 97);
}

function isBackground(attribute: string): boolean {
  const code = Number(attribute.split(";")[0]);
  return (code >= 40 && code <= 48) || (code >= 100 && code <= 107);
}

interface SgrPaint {
  /** Whether a background color is on. */
  background: boolean;
  /** Whether reverse video (SGR 7) is on. */
  reverse: boolean;
}

function paintAfterSgr(params: string, paint: SgrPaint): SgrPaint {
  let { background, reverse } = paint;
  for (const attribute of sgrAttributes(params)) {
    if (attribute === "0") {
      background = false;
      reverse = false;
    } else if (attribute === "49") background = false;
    else if (attribute === "7") reverse = true;
    else if (attribute === "27") reverse = false;
    else if (isBackground(attribute)) background = true;
  }
  return { background, reverse };
}

/** The same color drawn on the other plane: `31` and `41`, `38;5;n` and `48;5;n`, `91` and `101`. */
function swapPlane(attribute: string): string {
  const [code, ...rest] = attribute.split(";");
  return [String(Number(code) + (isForeground(attribute) ? 10 : -10)), ...rest].join(";");
}

export interface AnsiRun {
  text: string;
  /** Whether the run is drawn in reverse video; its SGR colors are already swapped. */
  reverse: boolean;
}

/**
 * Splits terminal text into runs in and out of reverse video (SGR 7), which ansi_up does not
 * draw. Inside a reversed run every color is written on the other plane, so a renderer that
 * gives the run the default colors swapped draws what a terminal does: an explicit foreground
 * becomes the background and the other way round, a default one the other plane's default.
 */
export function splitReverseVideo(text: string): AnsiRun[] {
  if (!text.includes("\x1B[")) return [{ text, reverse: false }];
  const runs: AnsiRun[] = [];
  let fg: string | null = null;
  let bg: string | null = null;
  let reverse = false;
  let current: AnsiRun = { text: "", reverse: false };
  let last = 0;
  for (const match of text.matchAll(SGR_RE)) {
    current.text += text.slice(last, match.index);
    last = match.index + match[0].length;
    const wasReverse = reverse;
    let kept: string[] = [];
    for (const attribute of sgrAttributes(match[1])) {
      if (attribute === "0") {
        fg = bg = null;
        reverse = false;
        kept = ["0"];
      } else if (attribute === "7") reverse = true;
      else if (attribute === "27") reverse = false;
      else if (attribute === "39") fg = null;
      else if (attribute === "49") bg = null;
      else if (isForeground(attribute)) fg = attribute;
      else if (isBackground(attribute)) bg = attribute;
      else kept.push(attribute);
    }
    if (reverse !== current.reverse) {
      if (current.text) runs.push(current);
      current = { text: "", reverse };
    }
    if (!wasReverse && !reverse) {
      current.text += match[0];
      continue;
    }
    const colors = reverse
      ? [bg ? swapPlane(bg) : "39", fg ? swapPlane(fg) : "49"]
      : [fg ?? "39", bg ?? "49"];
    current.text += `\x1B[${[...kept, ...colors].join(";")}m`;
  }
  current.text += text.slice(last);
  if (current.text) runs.push(current);
  return runs;
}

/**
 * Whether a terminal line shows nothing: no character but whitespace, and no whitespace on a
 * background color or in reverse video either (a component draws a bar or a rule as colored
 * spaces, an input its cursor as a reversed one).
 */
export function isBlankAnsiLine(line: string): boolean {
  if (!line.includes("\x1B")) return line.trim() === "";
  return visibleCharPositions(resolveTuiCursorMarkers(line)).every(
    (position) => !position.painted && position.char.trim() === "",
  );
}

/**
 * The characters a terminal line shows, each with whether it is painted: on a background color or
 * in reverse video, so even a space shows (a drawn bar, a cursor).
 */
function visibleCharPositions(text: string): Array<{ start: number; end: number; char: string; painted: boolean }> {
  const positions: Array<{ start: number; end: number; char: string; painted: boolean }> = [];
  let paint: SgrPaint = { background: false, reverse: false };
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      SGR_AT_RE.lastIndex = i;
      const sgr = SGR_AT_RE.exec(text);
      if (sgr) {
        paint = paintAfterSgr(sgr[1], paint);
        i += sgr[0].length;
        continue;
      }
      ANSI_ESCAPE_AT_RE.lastIndex = i;
      const escape = ANSI_ESCAPE_AT_RE.exec(text);
      if (escape) {
        i += escape[0].length;
        continue;
      }
    }
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    positions.push({ start: i, end: i + char.length, char, painted: paint.background || paint.reverse });
    i += char.length;
  }
  return positions;
}

function removeVisibleCharAt(text: string, index: number): string {
  const positions = visibleCharPositions(text);
  const pos = positions[index];
  if (!pos) return text;
  return text.slice(0, pos.start) + text.slice(pos.end);
}

function firstVisibleChar(text: string): string | undefined {
  return visibleCharPositions(text)[0]?.char;
}

function lastNonSpaceVisibleCharIndex(text: string): number {
  const positions = visibleCharPositions(text);
  for (let i = positions.length - 1; i >= 0; i--) {
    if (positions[i].char.trim() !== "") return i;
  }
  return -1;
}

/** Drops the trailing spaces a line shows as nothing, keeping the escapes between them. */
function trimEndVisibleSpaces(text: string): string {
  const positions = visibleCharPositions(text);
  let next = text;
  for (let i = positions.length - 1; i >= 0; i--) {
    const { start, end, char, painted } = positions[i];
    if (painted || char.trim() !== "") break;
    next = next.slice(0, start) + next.slice(end);
  }
  return next;
}

export function normalizeCustomPanelLines(lines: string[]): string[] {
  const horizontalFrameLine = /^[┌├└╭╰][─┬┴┼]+[┐┤┘╮╯]$/;
  const normalized: string[] = [];

  for (const rawLine of lines) {
    const lineWithoutCursor = resolveTuiCursorMarkers(rawLine);
    const plain = stripAnsi(lineWithoutCursor).trimEnd();
    if (horizontalFrameLine.test(plain)) continue;

    let line = lineWithoutCursor;
    const first = firstVisibleChar(line);
    if (first === "│" || first === "┃") {
      line = removeVisibleCharAt(line, 0);
      if (firstVisibleChar(line) === " ") line = removeVisibleCharAt(line, 0);
    }

    const rightBorderIndex = lastNonSpaceVisibleCharIndex(line);
    const rightBorder = rightBorderIndex >= 0 ? visibleCharPositions(line)[rightBorderIndex]?.char : undefined;
    if (rightBorder === "│" || rightBorder === "┃") {
      line = removeVisibleCharAt(line, rightBorderIndex);
    }

    normalized.push(trimEndVisibleSpaces(line));
  }

  // A row of painted spaces shows: a `Box`'s vertical padding, an empty input's cursor.
  while (normalized.length > 0 && isBlankAnsiLine(normalized[0])) normalized.shift();
  while (normalized.length > 0 && isBlankAnsiLine(normalized[normalized.length - 1])) normalized.pop();
  return normalized.length ? normalized : lines.map(resolveTuiCursorMarkers);
}

// Made on first use: Firefox before 125 has no Intl.Segmenter. There code points stand in for
// graphemes, so a ZWJ emoji is boxed in parts.
let graphemeSegmenter: Intl.Segmenter | null | undefined;
function graphemes(text: string): Iterable<string> {
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  }
  if (!graphemeSegmenter) return Array.from(text);
  return Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment);
}
const NON_ASCII_RE = /[^\x00-\x7E]/;
const LEADING_NON_PRINTING_RE = /^[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{M}]+/u;
const SYMBOL_RE = /^\p{S}/u;

/** Terminal columns of one grapheme, as pi-tui's `visibleWidth()` counts them for it. */
function graphemeCells(grapheme: string): number {
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
  }
  const base = grapheme.replace(LEADING_NON_PRINTING_RE, "");
  const cp = base.codePointAt(0);
  if (cp === undefined) return 0;
  // Emoji presentation, ZWJ sequences and regional indicators take two cells in pi-tui.
  if (base.includes("\uFE0F") || base.includes("\u200D") || (cp >= 0x1f1e6 && cp <= 0x1f1ff)) return 2;
  return eastAsianWidth(cp);
}

/**
 * The cells a grapheme must be boxed in to keep its terminal columns, or 0 to
 * leave it as text. Wide characters, and symbols a fallback face may draw at
 * its own width (☑, ✓). Letters stay text: a box would cut a word apart
 * (right-to-left order, joining, line breaks). So do box drawing and arrows,
 * which the bundled Sarasa Term already draws at one column.
 */
function boxedCells(grapheme: string): number {
  const cells = graphemeCells(grapheme);
  if (cells === 2) return 2;
  if (cells !== 1 || !SYMBOL_RE.test(grapheme)) return 0;
  const cp = grapheme.codePointAt(0)!;
  return (cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x2500 && cp <= 0x259f) ? 0 : 1;
}

/**
 * Puts the characters of `ansi_up`'s HTML that a font may draw off the column
 * grid in a box of their terminal width (`.ansi-cell-1` / `.ansi-cell-2`), so
 * text laid out in pi's terminal columns keeps them. Tags and their attributes
 * are left alone; entities are ASCII and never wrapped.
 */
export function wrapTerminalCells(html: string): string {
  if (!NON_ASCII_RE.test(html)) return html;
  return html.split(/(<[^>]*>)/).map((part, index) => {
    if (index % 2 === 1 || !NON_ASCII_RE.test(part)) return part;
    let out = "";
    for (const segment of graphemes(part)) {
      const cells = NON_ASCII_RE.test(segment) ? boxedCells(segment) : 0;
      out += cells ? `<span class="ansi-cell-${cells}">${segment}</span>` : segment;
    }
    return out;
  }).join("");
}
