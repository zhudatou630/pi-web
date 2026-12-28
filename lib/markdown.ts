import type { Element as HastElement, Root as HastRoot, RootContent as HastContent } from "hast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Content, Link, Parent, Root } from "mdast";
import { urlAttributes } from "html-url-attributes";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import type { Plugin, Processor } from "unified";
import { visit } from "unist-util-visit";
import { VFile } from "vfile";
import type { Extension } from "micromark-util-types";
import { defaultUrlTransform, type Options as ReactMarkdownOptions } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { isImagePath } from "./file-types";
import { FENCE, LIST_ITEM_FENCE, leavesListItem } from "./markdown-blocks";
import { isProseMathText } from "./markdown-prose-math";

// Link schemes of desktop apps that open a note, a file or a meeting (#1108).
// A fixed list, not "any scheme but javascript:": the text comes from the model
// and from repository files, and OS handlers such as ms-msdt: or search-ms:
// have been exploited through a clicked link.
const appLinkSchemes = [
  "obsidian", "logseq", "notion",
  "vscode", "vscode-insiders", "cursor", "zed", "jetbrains",
  "zoommtg", "zoomus", "msteams", "slack",
];
const appLinkPattern = new RegExp(`^(?:${appLinkSchemes.join("|")}):`, "i");

const markdownSanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "file", ...appLinkSchemes],
  },
  strip: [...(defaultSchema.strip || []), "iframe", "object", "style", "form"],
};

// The colon looks like a scheme to both URL filters. Carry just this grammar
// through sanitize as a file URL; do not allow arbitrary dotted schemes.
const bareLineHref = /^[^\s/:?#\\]+\.[a-z\d]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/i;
const bareLinePrefix = "file:bare-line:";

/** react-markdown's URL filter, plus links to the apps above. */
export function markdownAppUrlTransform(value: string): string | undefined {
  if (bareLineHref.test(value)) return undefined;
  return appLinkPattern.test(value) ? value : defaultUrlTransform(value) || undefined;
}

/** Also keeps `file:` links, for renderers that open local files in the app. */
export function markdownUrlTransform(value: string): string | undefined {
  const href = value.startsWith(bareLinePrefix) ? value.slice(bareLinePrefix.length) : value;
  if (bareLineHref.test(href)) return href;
  return /^file:/i.test(value) ? value : markdownAppUrlTransform(value);
}

const escapedInlineCodePattern = /(?<![\\`])`((?:[^`\n]|\\`)+?)(?<![\\`])`(?!`)/g;

function rewriteEscapedInlineCodeBackticks(line: string): string {
  return line.replace(escapedInlineCodePattern, (match, content: string) => {
    const code = content.replace(/\\`/g, "`");
    if (code === content) return match;
    const marker = "`".repeat(Math.max(...(code.match(/`+/g)?.map((run) => run.length) ?? [0])) + 1);
    return `${marker}${code}${marker}`;
  });
}

// Ask CommonMark for verbatim ranges only when a candidate coexists with possible code.
// Counting indentation or backticks ourselves misses code nested in lists and quotes.
export function normalizeLocalFileLinks(markdown: string): string {
  const verbatim: { start: number; end: number }[] = [];
  let checkedCode = false;
  let index = 0;
  return markdown.replace(/\]\(((?:file:\/\/|\/(?!\/)|[a-z]:\/)[^<>()\r\n\t]*)\)/gi, (match, target: string, offset: number) => {
    if (!target.includes(" ") || target.endsWith(" ") || / (["']).*\1$/.test(target)) return match;
    if (!checkedCode) {
      checkedCode = true;
      if (/[`<\t]|~~~| {4}/.test(markdown)) {
        const visit = (node: Root | Content): void => {
          if (node.type === "code" || node.type === "inlineCode" || node.type === "html") {
            const pos = node.position;
            if (pos?.start.offset != null && pos.end.offset != null) verbatim.push({ start: pos.start.offset, end: pos.end.offset });
          } else if ("children" in node) node.children.forEach(visit);
        };
        visit(fromMarkdown(markdown));
      }
    }
    while (index < verbatim.length && verbatim[index].end <= offset) index++;
    if (index < verbatim.length && verbatim[index].start < offset + match.length) return match;
    return `](<${target}>)`;
  });
}

/**
 * While a reply is streaming, hide an unclosed trailing Markdown link destination
 * (`[label](file:///...` or `[label](https://...`) so long file paths do not flash
 * and wrap before the closing `)` arrives.
 */
export function hideIncompleteStreamingLink(markdown: string): string {
  const match = /(!?)\[([^[\]\r\n]+)\]\(([^\r\n()]*)$/.exec(markdown);
  if (!match) return markdown;
  const [, bang, label, target] = match;
  const bracketIndex = match.index + bang.length;

  // Escaped `[` is literal text, not a link.
  let backslashes = 0;
  for (let i = bracketIndex - 1; i >= 0 && markdown[i] === "\\"; i--) backslashes++;
  if (backslashes % 2 === 1) return markdown;

  // Allow empty target (just after `](`), single-token URLs/paths, or space-containing local paths.
  if (target.length > 0 && /\s/.test(target) && !/^(?:<|file:\/\/|\/(?!\/)|[a-z]:\/)/i.test(target)) {
    return markdown;
  }

  // Skip when the trailing match sits inside an open fenced code block or inline code span.
  const prefix = markdown.slice(0, match.index);
  let fenceChar = "";
  let fenceLength = 0;
  let inlineCodeMarkerSize = 0;
  for (const line of prefix.split("\n")) {
    if (fenceChar) {
      const close = new RegExp(`^ {0,3}${fenceChar}{${fenceLength},}[ \\t]*$`);
      if (close.test(line)) {
        fenceChar = "";
        fenceLength = 0;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open && inlineCodeMarkerSize === 0) {
      const marker = open[1];
      if (marker[0] !== "`" || !line.slice(open[0].length).includes("`")) {
        fenceChar = marker[0];
        fenceLength = marker.length;
        continue;
      }
    }
    inlineCodeMarkerSize = updateInlineCodeMarker(line, inlineCodeMarkerSize);
  }
  if (fenceChar || inlineCodeMarkerSize > 0) return markdown;

  // Skip indented code lines (4+ spaces or leading tab on the final line).
  const lastLineStart = prefix.lastIndexOf("\n") + 1;
  const lastLinePrefix = prefix.slice(lastLineStart);
  if (/^(?: {4}|\t)/.test(lastLinePrefix)) return markdown;

  return `${prefix}${label}`;
}

// Keep columns intact so the raw-tag match can be used on the original line.
function blankCodeSpans(line: string, markerSize: number): string {
  let out = "";
  let cursor = 0;
  markerSize = updateInlineCodeMarker(line, markerSize, (start, end, inCode) => {
    out += (inCode ? " ".repeat(start - cursor) : line.slice(cursor, start)) + " ".repeat(end - start);
    cursor = end;
  });
  return out + (markerSize ? " ".repeat(line.length - cursor) : line.slice(cursor));
}

export function normalizeDisplayMath(markdown: string): string {
  const lineBreak = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const normalized: string[] = [];
  let fence: { marker: string; size: number; depth: number; indent: number } | null = null;
  let inlineCodeMarkerSize = 0;
  let rawCodeTag: string | null = null;
  const unmatchedDisplayMathUntil = new Map<string, number>();
  const untouchedCloseAt = new Set<number>();

  for (let index = 0; index < lines.length; index++) {
    let line = lines[index];

    if (rawCodeTag) {
      normalized.push(line);
      if (new RegExp(`</${rawCodeTag}\\s*>`, "i").test(line)) rawCodeTag = null;
      continue;
    }

    const { quote, depth, body } = splitBlockquote(line);
    // Inside a fence only its own `>` markers are the container's; deeper ones are code.
    let fenceBody: string = fence ? splitBlockquote(line, fence.depth).body : body;
    // Leaving a blockquote or a list item also ends a code fence opened inside it.
    if (fence && (depth < fence.depth || leavesListItem(fenceBody, fence.indent))) {
      fence = null;
      fenceBody = body;
    }
    const listItemFence: RegExpMatchArray | null = fence ? null : fenceBody.match(LIST_ITEM_FENCE);
    const fenceLine: string = fenceBody.slice(listItemFence?.[1].length ?? fence?.indent ?? 0);
    const fenceMatch = fenceLine.match(FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const size = fenceMatch[1].length;
      if (!fence) fence = { marker, size, depth, indent: listItemFence?.[1].length ?? 0 };
      else if (marker === fence.marker && size >= fence.size && /^[ \t]*$/.test(fenceLine.slice(fenceMatch[0].length))) fence = null;
      inlineCodeMarkerSize = 0;
      normalized.push(line);
      continue;
    }

    if (fence) {
      normalized.push(line);
      continue;
    }

    const rawTag = /<(code|pre|script|style)\b/i;
    let rawCodeOpen = line.match(rawTag);
    if (rawCodeOpen && (inlineCodeMarkerSize || line.includes("`"))) rawCodeOpen = blankCodeSpans(line, inlineCodeMarkerSize).match(rawTag);
    if (rawCodeOpen) {
      const tag = rawCodeOpen[1].toLowerCase();
      const remainder = line.slice((rawCodeOpen.index ?? 0) + rawCodeOpen[0].length);
      if (!new RegExp(`</${tag}\\s*>`, "i").test(remainder)) rawCodeTag = tag;
      inlineCodeMarkerSize = 0;
      normalized.push(line);
      continue;
    }

    // Nested list items often indent `$$` past 3 spaces. Those lines look like
    // indented code at column 0, but leaving them untouched lets remark-math
    // start a math block it never closes.
    if (line.trim() === "" || (/^(?: {4}|\t)/.test(line) && !/^[ \t]*\$\$/.test(line))) {
      inlineCodeMarkerSize = 0;
      normalized.push(line);
      continue;
    }

    if (untouchedCloseAt.has(index)) {
      inlineCodeMarkerSize = 0;
      normalized.push(line);
      continue;
    }

    if (!inlineCodeMarkerSize) line = rewriteEscapedInlineCodeBackticks(line);

    if (inlineCodeMarkerSize || line.includes("`")) {
      const startsInCode = inlineCodeMarkerSize > 0;
      inlineCodeMarkerSize = updateInlineCodeMarker(line, inlineCodeMarkerSize);
      // Code spans that open and close on this line: rewrite only the prose around them.
      normalized.push(startsInCode || inlineCodeMarkerSize ? line : normalizeInlineLine(line));
      continue;
    }

    // Bracket math may sit inside a blockquote; `$$` lines keep their raw-line handling.
    const single = body.match(/^([ ]{0,3})\\\[[ \t]*(.+?)[ \t]*\\\][ \t]*$/)
      ?? line.match(/^([ \t]*)\$\$(.+)\$\$[ \t]*$/);
    const loose = single ? null : body.match(/^([ ]{0,3})\[[ \t]*(.+?)[ \t]*\][ \t]*$/);
    const oneLine = single ?? loose;
    const math = oneLine?.[2].trim();
    if (oneLine && math && (!loose || isLikelyMathExpression(math))) {
      pushDisplayMath(normalized, oneLine[1], [math], quote);
      continue;
    }

    const bracketStart = body.match(/^([ ]{0,3})\\\[[ \t]*$/);
    if (bracketStart) {
      const closingIndex = findBracketDisplayClose(lines, index + 1, depth);
      if (closingIndex !== -1) {
        const content = lines.slice(index + 1, closingIndex);
        pushDisplayMath(normalized, bracketStart[1], quote ? content.map((row) => splitBlockquote(row).body) : content, quote);
        index = closingIndex;
        continue;
      }
    }

    // A detached, column-zero block already parses. Repair glued fences and
    // indent nested content so remark-math doesn't see a lazy continuation.
    const bare = line.match(/^([ \t]*)\$\$\s*$/);
    const opening = bare ?? line.match(/^([ \t]*)\$\$(.+)$/);
    if (opening) {
      const indent = opening[1];
      const first = opening[2]?.trimEnd();
      // Leave inline math with a mid-line close alone (e.g. $$x$$ and text).
      if (bare || (first && !first.includes("$$"))) {
        const closing = findDisplayMathClose(lines, index + 1, indent, unmatchedDisplayMathUntil);
        if (closing && (first || closing.glued || indent !== "")) {
          pushDisplayMath(normalized, indent, lines.slice(index + 1, closing.index), "", first, closing.content);
          index = closing.index;
        } else if (closing) {
          untouchedCloseAt.add(closing.index);
          normalized.push(line);
        } else {
          normalized.push(escapeUnmatchedDisplayMathOpen(line));
        }
        continue;
      }
    }

    normalized.push(normalizeInlineLine(line));
  }

  return normalized.join(lineBreak);
}

function pushDisplayMath(output: string[], indent: string, content: string[], quote = "", first = "", last = ""): void {
  const fence = quote + indent + "$$";
  output.push(fence);
  if (first) output.push(quote + indent + first);
  for (const line of content) output.push(quote + indentDisplayMathContent(line, indent));
  if (last) output.push(quote + indent + last);
  output.push(fence);
}

function splitBlockquote(line: string, maxDepth = Infinity) {
  const marker = / {0,3}>[ \t]?/y;
  let depth = 0;
  let end = 0;
  while (depth < maxDepth && marker.test(line)) {
    depth++;
    end = marker.lastIndex;
  }
  return { quote: line.slice(0, end), depth, body: line.slice(end) };
}

interface DisplayMathClose {
  index: number;
  content: string;
  glued: boolean;
}

function findDisplayMathClose(
  lines: string[],
  startIndex: number,
  indent: string,
  unmatchedUntil: Map<string, number>,
): DisplayMathClose | null {
  const knownUnmatchedUntil = unmatchedUntil.get(indent);
  if (knownUnmatchedUntil !== undefined && startIndex < knownUnmatchedUntil) return null;

  for (let index = startIndex; index < lines.length; index++) {
    const line = lines[index];
    if (isDisplayMathFence(line, indent)) return { index, content: "", glued: false };

    // A new Markdown block cannot belong to the preceding formula. In particular,
    // do not let a later sibling list item provide a closing `$$` for this block.
    if (
      isDisplayMathBlockBoundary(line, lines[index - 1], indent) ||
      isDisplayMathOpeningLine(line)
    ) {
      unmatchedUntil.set(indent, index);
      return null;
    }

    const content = getDisplayMathGluedCloseContent(line, indent);
    if (content !== null) return { index, content, glued: true };
  }

  // Multiple unmatched glued openers with the same indentation previously each
  // scanned to EOF. Cache this range so the overall search remains linear.
  unmatchedUntil.set(indent, lines.length);
  return null;
}

function escapeUnmatchedDisplayMathOpen(line: string): string {
  return line.replace(/^([ \t]*)\$\$/, (_match, indent: string) => `${indent}\\$\\$`);
}

function lineAfterMathIndent(line: string, indent: string): string | null {
  if (line.startsWith(indent)) return line.slice(indent.length);
  const whitespace = line.match(/^[ \t]*/)?.[0] ?? "";
  if (indent && whitespace.length < indent.length) return line.slice(whitespace.length);
  return null;
}

function isDisplayMathFence(line: string, indent: string): boolean {
  if (indent === "") return /^ {0,3}\$\$\s*$/.test(line);
  const rest = lineAfterMathIndent(line, indent);
  return rest !== null && /^\$\$\s*$/.test(rest);
}

function getDisplayMathGluedCloseContent(line: string, indent: string): string | null {
  const rest = lineAfterMathIndent(line, indent);
  if (rest === null) return null;

  const match = rest.match(/^(.+?)\$\$\s*$/);
  if (!match) return null;

  const content = match[1].trimEnd();
  return content && !content.includes("$$") ? content : null;
}

function isDisplayMathOpeningLine(line: string): boolean {
  return /^[ \t]*\$\$(?:\S|[ \t]+\S)/.test(line);
}

function isDisplayMathBlockBoundary(line: string, previous: string, indent: string): boolean {
  if (
    /^ {0,3}(`{3,}|~{3,})/.test(line) ||
    /^ {0,3}#{1,6}(?:[ \t]+|$)/.test(line) ||
    /<(code|pre|script|style)\b/i.test(line)
  ) {
    return true;
  }

  // Pretty-printed formulas put `-`/`+` on their own line, start a line with
  // `- \beta`, or with `>0` inside cases. Such a line only starts a list item or
  // blockquote when it leaves the formula's container (a sibling list item) or
  // follows a blank line.
  if (!/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+\S|^ {0,3}>/.test(line)) return false;
  return (line.match(/^[ \t]*/)?.[0].length ?? 0) < indent.length || previous.trim() === "";
}

function indentDisplayMathContent(line: string, indent: string): string {
  if (!indent || !line || line.startsWith("\t")) return line;

  const leadingSpaces = line.match(/^ */)?.[0].length ?? 0;
  if (leadingSpaces >= indent.length) return line;
  return `${indent.slice(leadingSpaces)}${line}`;
}

function findBracketDisplayClose(lines: string[], startIndex: number, depth: number): number {
  for (let index = startIndex; index < lines.length; index++) {
    const { depth: lineDepth, body: line } = splitBlockquote(lines[index]);
    if (lineDepth !== depth) return -1;
    if (/^ {0,3}\\\][ \t]*$/.test(line)) return index;

    // Do not pair delimiters across another Markdown block boundary.
    if (
      /^ {0,3}(`{3,}|~{3,})/.test(line) ||
      /^ {0,3}\\\[[ \t]*$/.test(line) ||
      /<(code|pre|script|style)\b/i.test(line)
    ) {
      return -1;
    }
  }

  return -1;
}

function updateInlineCodeMarker(
  line: string,
  markerSize: number,
  onRun?: (start: number, end: number, inCode: boolean) => void,
): number {
  for (const run of line.matchAll(/`+/g)) {
    const size = run[0].length;
    onRun?.(run.index, run.index + size, markerSize !== 0);
    if (!markerSize) markerSize = size;
    else if (size === markerSize) markerSize = 0;
  }
  return markerSize;
}

// Every alternative stops at its own next opener, so a line of unclosed ones stays cheap.
const VERBATIM_INLINE = new RegExp([
  /(`+)[^`][\s\S]*?(?<!`)\1(?!`)/, // code span
  /<!--.*?(?:-->|$)/,
  /<\/?[a-z][\w:-]*(?=[\s/>])(?:"[^"]*"|'[^']*'|[^<>"'\\])*>/, // HTML tag
  // Link destination, also one still streaming; `[0, 1](where …)` is prose.
  /(?<!\\)\]\((?:<[^<>]*>|(?:\\.|[^\s\\()]|\((?:\\.|[^\s\\()])*\))*)(?=\s*\)|\s+["'(]|$)/,
  /\b(?:https?|file|mailto):[^\s<>、。，；：！？（）]*/,
].map((pattern) => pattern.source).join("|"), "gi");

// Swap verbatim spans for placeholders so their `$`, `|` and `\(` stay as written.
function normalizeInlineLine(line: string): string {
  if (!line.includes("$") && !line.includes("\\(")) return line;
  if (line.includes("\uE000")) return line;
  const spans: string[] = [];
  const masked = line.replace(VERBATIM_INLINE, (span) => `\uE000${spans.push(span) - 1}\uE000`);
  return escapeTableMathPipes(normalizeInlineLatexMath(masked)).replace(/\uE000(\d+)\uE000/g, (_match, index: string) => spans[Number(index)]);
}

// Escapes are read in pairs: `\\(` is a TeX line break before a parenthesis, a second `\(` ends the attempt.
const INLINE_LATEX_MATH = /(?<!\\)\\\(((?:\\[^()`\uE000]|[^\\`$\uE000])+)\\\)/g;

function normalizeInlineLatexMath(line: string): string {
  if (/^\s{0,3}\[[^\]]+\]:/.test(line)) return line;
  // A map such as \(F:\Sigma\to S^3\) is not a drive path: look for one only
  // outside paired math, keeping the delimiters so C:\(draft\) stays a path.
  if (/\b[A-Za-z]:\\/.test(line.replace(INLINE_LATEX_MATH, "\\( \\)"))) return line;

  // `\$` (a literal dollar inside TeX) would close single-dollar math early, so
  // such formulas use `$$`, which remark-math also renders inline mid-line.
  // The same for `$...\$...$`; a TeX command or a tight `$\$25,000$` tells it from prose prices like `$5 or \$6 $`.
  return line.replace(
    INLINE_LATEX_MATH,
    (match, math: string) => (!math.trim() ? match : math.includes("$") ? `$$${math}$$` : `$${math}$`),
  ).replace(
    /(?<![\\$])\$(?!\$)((?:\\[^$\uE000]|[^\\$\uE000])*\\\$(?:\\[^\uE000]|[^\\$\uE000])*)\$(?!\$)/g,
    (match, math: string) => (isLikelyMathExpression(math) || /^\\\$.*\S$/.test(math) ? `$$${math}$$` : match),
  );
}

// GFM splits table cells on `|` before inline math is parsed, so `$|x|$` in a
// row breaks the column count and the whole table renders as a paragraph.
// `\|` would survive the split but means `‖` in TeX; `\vert` renders as `|`.
// Price/prose pairs are not math: skip them exactly as remarkCurrencySafeMath
// will, and retry from their closing `$`.
function escapeTableMathPipes(line: string): string {
  if (!/^ {0,3}\|/.test(line)) return line;
  const pair = /(?<![\\$])\$(?!\$)(\S(?:[^$\n]*?\S)?)(?<![\\$])\$(?!\$)/g;
  let output = "";
  let copied = 0;
  for (let match; (match = pair.exec(line));) {
    const end = match.index + match[0].length;
    // Retrying from the closing `$` is safe here: the pair regex needs non-space right after
    // an opening `$`, so a prose pair's closer can only open again when it is really `$NAME`.
    if (isPriceNotMath(match[1], line[end]) || isProseMathText(match[1])) {
      pair.lastIndex = end - 1;
      continue;
    }
    output += `${line.slice(copied, match.index)}$${match[1].replace(/(?<!\\)\|/g, "\\vert ")}$`;
    copied = end;
  }
  return output + line.slice(copied);
}

// `content` is between single `$`s; `next` is the character after the closing `$`.
function isPriceNotMath(content: string, next: string | undefined): boolean {
  const startsWithAmount = /^\s*[+-]?(?:\d|\.\d)/.test(content);
  const closesBeforeNumber = next !== undefined && /^[0-9]$/.test(next);
  const mismatchedPadding = /^\s/.test(content) !== /\s$/.test(content);
  return startsWithAmount && (closesBeforeNumber || mismatchedPadding);
}

function isLikelyMathExpression(value: string): boolean {
  return /\\[A-Za-z]+/.test(value) && !/\b(?:https?|file|mailto):|\b[A-Za-z]:\\|^\\\\/i.test(value);
}

// singleTilde:false requires ~~double~~ tildes for strikethrough. A single `~`
// is the standard CJK numeric-range separator (e.g. "5~7U", "100~200倍"), and
// GFM's default single-tilde strikethrough silently mangled such ranges (#385).
const remarkGfmOptions = { singleTilde: false } as const;

const cjkPunctuationPattern =
  /[\u3001\u3002\u3008-\u3011\u3014-\u301B\uFF01\uFF08\uFF09\uFF0C\uFF1A\uFF1B\uFF1F\u2018\u2019\u201C\u201D\u2013\u2014\u2026\u00B7\uFF5E\u301C]/;

// Only bare GFM autolinks have source equal to their label; explicit links
// (including URLs with punctuation) and genuine CJK paths stay untouched.
export function splitAutolinkLiteralsAtCjkPunctuation(tree: Root, source: string): void {
  const walk = (node: Root | Parent): void => {
    const children = node.children as Content[];
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      if (child.type === "link") splitAutolinkLiteral(children, index, child, source);
      const current = children[index];
      if ("children" in current && Array.isArray(current.children)) walk(current as Parent);
    }
  };
  walk(tree);
}

function splitAutolinkLiteral(siblings: Content[], index: number, node: Link, source: string): void {
  if (node.title != null || node.children.length !== 1) return;
  const textNode = node.children[0];
  if (textNode.type !== "text") return;
  const start = node.position?.start;
  const end = node.position?.end;
  if (start?.offset == null || end?.offset == null) return;
  if (source.slice(start.offset, end.offset) !== textNode.value) return;
  const text = textNode.value;
  const cut = text.search(cjkPunctuationPattern);
  if (cut <= 0 || !node.url.endsWith(text)) return;
  const head = text.slice(0, cut);
  const boundary = { line: start.line, column: start.column + cut, offset: start.offset + cut };
  node.url = node.url.slice(0, node.url.length - text.length) + head;
  textNode.value = head;
  node.position = { start, end: boundary };
  siblings.splice(index + 1, 0, { type: "text", value: text.slice(cut), position: { start: boundary, end } });
}

function remarkSplitAutolinkLiterals() {
  return (tree: Root, file: { value?: unknown }): void => {
    splitAutolinkLiteralsAtCjkPunctuation(tree, typeof file.value === "string" ? file.value : "");
  };
}

function remarkLocalFileLinks() {
  const walk = (node: Root | Content): void => {
    // Normalize local screenshots before sanitization, never turning an authority into a remote image.
    if (node.type === "image") {
      if (/^file:\/\/\/[^/\\]/i.test(node.url) && isImagePath(node.url.split(/[?#]/, 1)[0])) {
        node.url = node.url.slice("file://".length);
      } else {
        node.url = node.url.replace(/^sandbox:(?=\/[^/\\])/, "");
      }
    }
    if (node.type === "link" || node.type === "definition") {
      if (/^\/?[a-z]:\//i.test(node.url)) node.url = `file:///${node.url.replace(/^\//, "")}`;
      else if (bareLineHref.test(node.url)) node.url = bareLinePrefix + node.url;
    }
    if ("children" in node) node.children.forEach(walk);
  };
  return walk;
}

// Guard at tokenization, before ambiguous price/prose pairs swallow Markdown
// or a later formula's opening dollar. Register remark-math only once here.
// Keep remark-math's own tokenizer and resolver for real math, code and $$.
const closedProseDollars = new WeakMap<object, Set<number>>();

const remarkCurrencySafeMath: Plugin = function () {
  remarkMath.call(this);
  const data = this.data() as { micromarkExtensions?: Extension[] };
  const constructs = data.micromarkExtensions?.at(-1)?.text?.[36];
  for (const construct of Array.isArray(constructs) ? constructs : constructs ? [constructs] : []) {
    if (construct.name !== "mathText") continue;
    const tokenize = construct.tokenize;
    construct.tokenize = function (effects, ok, nok) {
      const start = this.now();
      const closedProse = closedProseDollars.get(this.parser);
      if (closedProse?.has(start.offset)) return nok;
      return tokenize.call(this, effects, (code) => {
        const end = this.now();
        const source = this.sliceSerialize({ start, end });
        if (source.startsWith("$") && !source.startsWith("$$")) {
          const next = code !== null && code >= 0 ? String.fromCodePoint(code) : undefined;
          const content = source.slice(1, -1);
          if (isPriceNotMath(content, next)) return nok(code);
          if (isProseMathText(content)) {
            // A pair written tight (`$模型输出$`, `$HOME$`) closes itself: its closing `$` must not
            // open the next formula. A trailing space means it was a stray opener (`$HOME 和 $x$`).
            if (!/\s$/.test(content)) {
              if (!closedProseDollars.has(this.parser)) closedProseDollars.set(this.parser, new Set());
              closedProseDollars.get(this.parser)!.add(end.offset - 1);
            }
            return nok(code);
          }
        }
        return ok(code);
      }, nok);
    };
  }
};

// CommonMark only closes `**` before whitespace or ASCII punctuation, so a Chinese
// run written as `**第一，节奏坏了。**Q2 证明…` rendered as literal asterisks: the
// closing `**` sits after a CJK punctuation mark. This plugin (CommonMark issue #650)
// accepts CJK punctuation as an emphasis boundary. Strikethrough is untouched.
// No front matter: a chat message is not a file, and a reply opening with a `---`
// line shows a rule over the rest, as pi's TUI does (#2011). File previews split
// real metadata off first with `splitMarkdownMetadata()` (lib/frontmatter.ts).
export const markdownRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [
  [remarkGfm, remarkGfmOptions],
  remarkLocalFileLinks,
  remarkSplitAutolinkLiterals,
  remarkCurrencySafeMath,
  remarkCjkFriendly,
];

// Bare custom <br> nodes avoid remark-rehype's extra newline after hard breaks
// (which pre-wrap would display twice). Code/math/html values stay untouched.
interface MarkdownTreeNode {
  type: string;
  value?: string;
  children?: MarkdownTreeNode[];
  data?: { hName?: string };
  position?: { start: { line: number }; end: { line: number } };
}
const LINE_ENDING = /[ \t]*(?:\r\n|\r|\n)[ \t]*/;
const HTML_BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
function literalUserHtml(parent: MarkdownTreeNode): void {
  if (!parent.children) return;
  parent.children = parent.children.map((node) => {
    if (node.type !== "html") {
      literalUserHtml(node);
      return node;
    }
    const text = { type: "text", value: node.value };
    return HTML_BLOCK_PARENTS.has(parent.type) ? { type: "paragraph", children: [text] } : text;
  });
}
function remarkLiteralUserHtml() {
  return (tree: MarkdownTreeNode) => literalUserHtml(tree);
}
function lineBreakNode(): MarkdownTreeNode {
  return { type: "lineBreak", data: { hName: "br" } };
}
function keepLineBreaks(parent: MarkdownTreeNode): void {
  if (!parent.children) return;
  parent.children = parent.children.flatMap((node) => {
    if (node.type === "break") return [lineBreakNode()];
    if (node.type !== "text" || !node.value) {
      keepLineBreaks(node);
      return [node];
    }
    return node.value.split(LINE_ENDING).flatMap((line, index) => [
      ...(index > 0 ? [lineBreakNode()] : []),
      ...(line ? [{ type: "text", value: line }] : []),
    ]);
  });
}
function remarkKeepLineBreaks() {
  return (tree: MarkdownTreeNode) => keepLineBreaks(tree);
}
export const markdownUserRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [
  ...(markdownRemarkPlugins ?? []),
  remarkLiteralUserHtml,
  remarkKeepLineBreaks,
];

// An extension's message may be laid out for a terminal (a status box, aligned bars), and pi's TUI
// keeps a paragraph's line indents. The parser drops them, so they come back from the source.
// Only a top-level paragraph: inside a list or a quote the line's whitespace is the container's.
function restoreLineIndents(paragraph: MarkdownTreeNode, sourceLines: string[]): void {
  if (!paragraph.position) return;
  let lineIndex = paragraph.position.start.line - 1;
  const indentNode = (): MarkdownTreeNode[] => {
    const indent = /^[ \t]*/.exec(sourceLines[lineIndex] ?? "")?.[0];
    return indent ? [{ type: "text", value: indent }] : [];
  };
  const firstLineIndent = indentNode();
  const walk = (parent: MarkdownTreeNode) => {
    parent.children = parent.children?.flatMap((node) => {
      if (node.type === "lineBreak") {
        lineIndex += 1;
        return [node, ...indentNode()];
      }
      if (node.children) walk(node);
      // A code span or image may cross lines without a line break node.
      else if (node.position) lineIndex += node.position.end.line - node.position.start.line;
      return [node];
    });
  };
  walk(paragraph);
  paragraph.children = [...firstLineIndent, ...(paragraph.children ?? [])];
}
function remarkTextLayout() {
  return (tree: MarkdownTreeNode, file: { value: unknown }) => {
    literalUserHtml(tree);
    keepLineBreaks(tree);
    const sourceLines = String(file.value).split(/\r\n|\r|\n/);
    for (const node of tree.children ?? []) {
      if (node.type === "paragraph") restoreLineIndents(node, sourceLines);
    }
  };
}
/** Extension (custom) messages: user-message rules plus each paragraph line's indent, as pi's TUI shows them. */
export const markdownTextLayoutRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [
  ...(markdownRemarkPlugins ?? []),
  remarkTextLayout,
];
export const markdownPreviewRemarkPlugins = markdownRemarkPlugins;

function hastText(node: HastContent): string {
  return node.type === "text" ? node.value : node.type === "element" ? node.children.map(hastText).join("") : "";
}

// After sanitizing: user HTML cannot forge the internal source attribute.
function rehypeDisplayMathSource() {
  return (tree: HastRoot): void => {
    const visit = (parent: HastRoot | HastElement): void => {
      parent.children = parent.children.map((child) => {
        if (child.type !== "element") return child;
        const code = child.tagName === "pre" && child.children.length === 1 ? child.children[0] : null;
        const classes = code?.type === "element" && code.tagName === "code" ? code.properties.className : null;
        if (Array.isArray(classes) && classes.includes("language-math")) {
          const text = hastText(child);
          return {
            type: "element",
            tagName: "div",
            // A ```math fence gets a newline appended by the compiler; a $$ block keeps its exact value.
            properties: { dataMathSource: classes.includes("math-display") ? text : text.replace(/\n$/, "") },
            children: [child],
          };
        }
        visit(child);
        return child;
      });
    };
    visit(tree);
  };
}

// Skip parse5 HTML5 reparsing when the HAST contains no raw HTML nodes; rehypeSanitize still runs.
function rehypeRawIfNeeded() {
  const rawTransformer = rehypeRaw();
  return (tree: HastRoot, file: unknown) => {
    let hasRaw = false;
    visit(tree, "raw", (node) => {
      hasRaw = true;
      // parse5 7 throws a RangeError on two lone low surrogates in a row.
      node.value = node.value.toWellFormed();
    });
    if (!hasRaw) return tree;
    return (rawTransformer as (tree: HastRoot, file: unknown) => HastRoot | void)(tree, file);
  };
}

function cloneHastNode<T extends HastContent>(node: T): T {
  if (node.type !== "element") return { ...node };
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.properties ?? {})) {
    properties[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    ...node,
    properties,
    children: node.children.map(cloneHastNode),
  } as T;
}

function mathClassesOf(node: HastContent): string[] | null {
  if (node.type !== "element") return null;
  const classes = node.properties?.className;
  if (!Array.isArray(classes)) return null;
  const strings = classes.filter((item): item is string => typeof item === "string");
  return strings.includes("language-math") || strings.includes("math-display") || strings.includes("math-inline")
    ? strings
    : null;
}

const KATEX_HAST_CACHE_LIMIT = 256;
const KATEX_HAST_MAX_FORMULA_CHARS = 4096;
const katexHastCache = new Map<string, HastContent[]>();

// KaTeX is a large chunk and most chats hold no formula, so it loads when the first one renders.
type RenderMath = (tree: HastRoot, file: VFile) => void;
let renderMath: RenderMath | null = null;
let katexLoading: Promise<void> | null = null;
const katexListeners = new Set<() => void>();

export function isKatexLoaded(): boolean {
  return renderMath !== null;
}

/** Loads KaTeX once; a failed load may be retried. */
export function loadKatex(): Promise<void> {
  katexLoading ??= import("rehype-katex").then(
    ({ default: rehypeKatex }) => {
      renderMath = (rehypeKatex as unknown as (options: { throwOnError: boolean; strict: boolean }) => RenderMath)({ throwOnError: false, strict: false });
      for (const listener of katexListeners) listener();
    },
    (error: unknown) => {
      katexLoading = null;
      throw error;
    },
  );
  return katexLoading;
}

export function subscribeKatex(listener: () => void): () => void {
  katexListeners.add(listener);
  return () => { katexListeners.delete(listener); };
}

/** Cheap superset of normalized Markdown that can hold a formula: `$`, a math fence, or its HTML classes. */
export function mayContainMath(markdown: string): boolean {
  return /\$|math/i.test(markdown);
}

function renderCachedMathScope(render: RenderMath, scope: HastElement, key: string, latexLength: number, file: VFile): HastContent[] {
  const cacheable = latexLength <= KATEX_HAST_MAX_FORMULA_CHARS;
  if (cacheable) {
    const cached = katexHastCache.get(key);
    if (cached) {
      katexHastCache.delete(key);
      katexHastCache.set(key, cached);
      return cached.map(cloneHastNode);
    }
  }
  const miniRoot: HastRoot = { type: "root", children: [cloneHastNode(scope)] };
  render(miniRoot, file ?? new VFile());
  if (cacheable) {
    const stored = miniRoot.children.map(cloneHastNode);
    katexHastCache.set(key, stored);
    if (katexHastCache.size > KATEX_HAST_CACHE_LIMIT) {
      katexHastCache.delete(katexHastCache.keys().next().value!);
    }
  }
  return miniRoot.children;
}

/** rehype-katex; until it has loaded, a formula shows its LaTeX. */
export function rehypeMath() {
  return (tree: HastRoot, file: VFile): void => {
    let pending = false;
    const walk = (parent: HastRoot | HastElement): void => {
      for (let index = 0; index < parent.children.length; index++) {
        const child = parent.children[index];
        if (child.type !== "element") continue;
        // `<pre><code class="language-math ...">` replaces `<pre>` in display mode, matching rehype-katex.
        const code = child.tagName === "pre" && child.children.find((inner) => inner.type === "element" && inner.tagName === "code");
        const codeClasses = code ? mathClassesOf(code) : null;
        const classes = codeClasses?.includes("language-math") && child.children.every((inner) => inner === code || (inner.type === "text" && !inner.value.trim()))
          ? codeClasses : mathClassesOf(child);
        if (classes) {
          const text = hastText(child);
          if (!renderMath) {
            pending = true;
            parent.children[index] = { type: "element", tagName: "span", properties: { dir: "ltr", dataMathPending: "" }, children: [{ type: "text", value: text }] };
            continue;
          }
          const replacement = renderCachedMathScope(renderMath, child, `${child.tagName}\0${classes.join(" ")}\0${text}`, text.length, file);
          parent.children.splice(index, 1, ...replacement);
          index += replacement.length - 1;
          continue;
        }
        walk(child);
      }
    };
    walk(tree);
    if (pending) {
      file.data.mathPending = true;
      loadKatex().catch(() => { /* Stays LaTeX; the next parse with a formula retries. */ });
    }
  };
}

const sanitizeMarkdown: NonNullable<ReactMarkdownOptions["rehypePlugins"]> = [rehypeRawIfNeeded, [rehypeSanitize, markdownSanitizeSchema]];
export const markdownRehypePlugins: ReactMarkdownOptions["rehypePlugins"] = [...sanitizeMarkdown, rehypeDisplayMathSource, rehypeMath];
export const markdownPreviewRehypePlugins: ReactMarkdownOptions["rehypePlugins"] = [...sanitizeMarkdown, rehypeMath];

export type MarkdownPluginVariant = "default" | "user" | "custom";
export type MarkdownUrlMode = "file" | "app";

type HastProcessor = Processor<Root, Root, HastRoot>;
const markdownProcessors = new Map<MarkdownPluginVariant, HastProcessor>();

function getMarkdownProcessor(variant: MarkdownPluginVariant): HastProcessor {
  let processor = markdownProcessors.get(variant);
  if (!processor) {
    const remarkPlugins = variant === "custom"
      ? markdownTextLayoutRemarkPlugins
      : variant === "user"
        ? markdownUserRemarkPlugins
        : markdownRemarkPlugins;
    processor = unified()
      .use(remarkParse)
      .use(remarkPlugins ?? [])
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(markdownRehypePlugins ?? [])
      .freeze() as unknown as HastProcessor;
    markdownProcessors.set(variant, processor);
  }
  return processor;
}

function applyMarkdownUrlTransform(tree: HastRoot, urlTransform: typeof markdownUrlTransform): void {
  visit(tree, (node, index, parent) => {
    if (node.type === "raw" && parent && typeof index === "number") {
      parent.children[index] = { type: "text", value: node.value };
      return index;
    }
    if (node.type === "element" && node.properties) {
      for (const key in urlAttributes) {
        if (Object.hasOwn(urlAttributes, key) && Object.hasOwn(node.properties, key)) {
          const test = urlAttributes[key];
          if (test === null || test.includes(node.tagName)) {
            const value = node.properties[key];
            node.properties[key] = urlTransform(String(value || ""));
          }
        }
      }
    }
    return undefined;
  });
}

const MARKDOWN_HAST_CACHE_MAX_ENTRIES = 256;
const MARKDOWN_HAST_CACHE_MAX_CHARS = 256 * 1024;
const MARKDOWN_HAST_SINGLE_MAX_CHARS = 128 * 1024;
const markdownHastCache = new Map<string, { tree: HastRoot; chars: number }>();
let markdownHastCachedChars = 0;

/** Parse Markdown into a reusable sanitized HAST tree, cached across closed streaming blocks and tab renders. */
export function parseCachedMarkdownHast(
  markdown: string,
  variant: MarkdownPluginVariant,
  urlMode: MarkdownUrlMode,
  cache = true,
): HastRoot {
  const cacheable = cache && markdown.length <= MARKDOWN_HAST_SINGLE_MAX_CHARS;
  const mathState = isKatexLoaded() && mayContainMath(markdown) ? "katex" : "";
  const cacheKey = cacheable ? `${variant}:${urlMode}:${mathState}:${markdown}` : "";
  if (cacheable) {
    const hit = markdownHastCache.get(cacheKey);
    if (hit) {
      markdownHastCache.delete(cacheKey);
      markdownHastCache.set(cacheKey, hit);
      return hit.tree;
    }
  }
  const processor = getMarkdownProcessor(variant);
  const file = new VFile(markdown);
  const tree = processor.runSync(processor.parse(file), file);
  applyMarkdownUrlTransform(tree, urlMode === "file" ? markdownUrlTransform : markdownAppUrlTransform);
  // A formula still waiting for KaTeX is not cached, so a remount retries a failed load.
  if (cacheable && !file.data.mathPending) {
    markdownHastCache.set(cacheKey, { tree, chars: markdown.length });
    markdownHastCachedChars += markdown.length;
    while (markdownHastCache.size > MARKDOWN_HAST_CACHE_MAX_ENTRIES || markdownHastCachedChars > MARKDOWN_HAST_CACHE_MAX_CHARS) {
      const oldestKey = markdownHastCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = markdownHastCache.get(oldestKey)!;
      markdownHastCache.delete(oldestKey);
      markdownHastCachedChars -= evicted.chars;
    }
  }
  return tree;
}
