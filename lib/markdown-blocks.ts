// A backtick after the marker makes it a code span, not a fence: "```npm test``` runs it".
// `(?!`)` keeps the whole run: giving backticks back would rescan the line for each one.
export const FENCE = /^ {0,3}(`{3,}(?!`)(?!.*`)|~{3,})/;
// A fence on a list marker's own line ("- ```js"). Only the first marker may be indented,
// so a line of spaced markers ("*   *   *") is read in linear time.
export const LIST_ITEM_FENCE = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})+)(`{3,}(?!`)(?!.*`)|~{3,})/;
const LIST_ITEM = /^(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/;
const HTML_TAG = /<[A-Za-z!/?]/;
const INLINE_CODE = /`[^`]*`/g;

/** Whether a line is indented less than a list item's text, which ends the item and a fence in it. */
export function leavesListItem(line: string, indent: number): boolean {
  return line.trim() !== "" && !/^ *\t/.test(line) && line.search(/[^ ]/) < indent;
}

/**
 * Splits markdown before top-level blocks that cannot belong to the block
 * above, so a streaming message renders block by block: finished blocks keep
 * their parse and only the last one is parsed again as text arrives (one parse
 * of the whole reply per chunk made a long reply quadratic). The pieces join
 * back to the input.
 *
 * A split goes only after a blank line, before a line that starts at column 0
 * and is not a list item: never inside a code fence or a `$$` math block,
 * never inside a loose list or an indented continuation. Raw HTML may wrap
 * blank lines (`<details>`, an inline `<b>` left open), so nothing after the
 * first line with a tag outside inline code is split. A rare miss only makes a block larger
 * or, at worst, renders one transiently apart while streaming: the finished
 * message is rendered whole.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: { marker: string; size: number; indent: number } | null = null;
  let inMath = false;
  let rawHtml = false;
  let afterBlank = false;

  for (const line of lines) {
    const blank = line.trim() === "";
    if (fence && leavesListItem(line, fence.indent)) fence = null;
    if (afterBlank && !blank && !fence && !inMath && !rawHtml && current.length > 0
      && !/^[ \t]/.test(line) && !LIST_ITEM.test(line)) {
      blocks.push(current.join("\n") + "\n");
      current = [];
    }
    current.push(line);

    const listItemFence: RegExpMatchArray | null = fence ? null : line.match(LIST_ITEM_FENCE);
    const fenceLine: string = line.slice(listItemFence?.[1].length ?? fence?.indent ?? 0);
    const fenceMatch = fenceLine.match(FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const size = fenceMatch[1].length;
      if (!fence) fence = { marker, size, indent: listItemFence?.[1].length ?? 0 };
      else if (marker === fence.marker && size >= fence.size && /^[ \t\r]*$/.test(fenceLine.slice(fenceMatch[0].length))) fence = null;
    } else if (!fence) {
      // Definitions are document-scoped, so references must share one parse.
      if (/^ {0,3}\[(?:\\.|[^\]\\\r\n])+\]:/.test(line)) return [markdown];
      const prose = line.replace(INLINE_CODE, "");
      if (HTML_TAG.test(prose)) rawHtml = true;
      if ((prose.match(/\$\$/g)?.length ?? 0) % 2 === 1) inMath = !inMath;
    }
    afterBlank = blank;
  }
  blocks.push(current.join("\n"));
  return blocks;
}

/** Only the unambiguous top-level code fence case; the normal parser owns everything else. */
export function parseStreamingFence(markdown: string): { lang: string; code: string } | null {
  if (/[\r\u0000\u2028\u2029]/.test(markdown)) return null;
  const headerEnd = markdown.indexOf("\n");
  const header = markdown.slice(0, headerEnd < 0 ? undefined : headerEnd);
  const open = /^(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/.exec(header);
  if (!open || /[\\&]/.test(header)) return null;
  const lang = open[2].toLowerCase();
  if (["math", "mermaid", "svg"].includes(lang)) return null;
  // Empty unlabelled fences take the inline-code renderer in our existing markdown path.
  if (headerEnd < 0) return lang ? { lang, code: "" } : null;
  const body = markdown.slice(headerEnd + 1);
  const closing = /^( {0,3})(`{3,}|~{3,})[ \t]*(?:\n|$)/gm;
  for (const match of body.matchAll(closing)) {
    if (match[2][0] !== open[1][0] || match[2].length < open[1].length) continue;
    if (body.slice(match.index + match[0].length).trim()) return null;
    const code = body.slice(0, Math.max(0, match.index - 1));
    return !lang && !code ? null : { lang, code };
  }
  const code = body.replace(/\n$/, "");
  return !lang && !code ? null : { lang, code };
}

export interface StreamingCodePieces {
  code: string;
  frozen: string[];
  offset: number;
  scanned: number;
  lines: number;
}

/** Append-only scans start at the new suffix; a rewritten fence resets the cuts. */
export function streamingCodePieces(code: string, previous?: StreamingCodePieces): StreamingCodePieces {
  const keep = previous && code.startsWith(previous.code);
  const state: StreamingCodePieces = keep
    ? { ...previous, code, frozen: [...previous.frozen] }
    : { code, frozen: [], offset: 0, scanned: 0, lines: 0 };
  for (let i = code.indexOf("\n", state.scanned); i >= 0; i = code.indexOf("\n", i + 1)) {
    if (++state.lines === 64) {
      // Blocks supply the boundary newline; retaining it here doubles a copied line break.
      state.frozen.push(code.slice(state.offset, i));
      state.offset = i + 1;
      state.lines = 0;
    }
  }
  state.scanned = code.length;
  return state;
}
