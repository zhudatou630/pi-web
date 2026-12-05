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
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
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

// Blank code spans in place, with updateInlineCodeMarker's run matching (`markerSize`: a span
// carried over from earlier lines), so only a tag outside them opens a raw block. Columns
// stay valid for the closing-tag search in the line as written.
function blankCodeSpans(line: string, markerSize: number): string {
  let out = "";
  for (let cursor = 0; cursor < line.length;) {
    if (line[cursor] !== "`") {
      out += markerSize ? " " : line[cursor];
      cursor++;
      continue;
    }
    let end = cursor + 1;
    while (line[end] === "`") end++;
    const runSize = end - cursor;
    if (markerSize === 0) markerSize = runSize;
    else if (runSize === markerSize) markerSize = 0;
    out += " ".repeat(runSize);
    cursor = end;
  }
  return out;
}

export function normalizeDisplayMath(markdown: string): string {
  const lineBreak = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const normalized: string[] = [];
  let fence: { marker: string; size: number } | null = null;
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

    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const size = fenceMatch[1].length;
      if (!fence) fence = { marker, size };
      else if (marker === fence.marker && size >= fence.size && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) fence = null;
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
      normalized.push(startsInCode || inlineCodeMarkerSize ? line : normalizeInlineLineOutsideCode(line));
      continue;
    }

    const bracketDisplayOneLine = line.match(/^([ ]{0,3})\\\[[ \t]*(.+?)[ \t]*\\\][ \t]*$/);
    if (bracketDisplayOneLine) {
      const math = bracketDisplayOneLine[2].trim();
      if (math) {
        // Keep the content line indented together with the `$$` fence. When the
        // formula is nested inside a GFM list item (indented `$$`), a content line
        // at column 0 becomes a "lazy continuation" line, which makes remark-math
        // mis-parse the fence pair: the opening `$$` turns into an empty math node
        // and the closing one swallows the rest of the document as math content.
        normalized.push(
          `${bracketDisplayOneLine[1]}$$`,
          `${bracketDisplayOneLine[1]}${math}`,
          `${bracketDisplayOneLine[1]}$$`,
        );
        continue;
      }
    }

    const looseBracketDisplayOneLine = line.match(/^([ ]{0,3})\[[ \t]*(.+?)[ \t]*\][ \t]*$/);
    if (looseBracketDisplayOneLine) {
      const math = looseBracketDisplayOneLine[2].trim();
      if (isLikelyMathExpression(math)) {
        normalized.push(
          `${looseBracketDisplayOneLine[1]}$$`,
          `${looseBracketDisplayOneLine[1]}${math}`,
          `${looseBracketDisplayOneLine[1]}$$`,
        );
        continue;
      }
    }

    const bracketDisplayStart = line.match(/^([ ]{0,3})\\\[[ \t]*$/);
    if (bracketDisplayStart) {
      const closingIndex = findBracketDisplayClose(lines, index + 1);
      if (closingIndex !== -1) {
        // Same lazy-continuation guard as above: indent content lines that sit at
        // column 0 so the block stays parseable when nested inside a list item.
        normalized.push(
          `${bracketDisplayStart[1]}$$`,
          ...lines.slice(index + 1, closingIndex).map((mathLine) =>
            indentDisplayMathContent(mathLine, bracketDisplayStart[1]),
          ),
          `${bracketDisplayStart[1]}$$`,
        );
        index = closingIndex;
        continue;
      }
    }

    const displayMathMatch = line.match(/^([ \t]*)\$\$(.+)\$\$[ \t]*$/);
    if (displayMathMatch) {
      const math = displayMathMatch[2].trim();
      if (math) {
        // See the comment on bracketDisplayOneLine: without matching indentation,
        // a formula nested in a GFM list item is mis-parsed by remark-math and the
        // text after the formula renders as a garbled KaTeX error block.
        normalized.push(
          `${displayMathMatch[1]}$$`,
          `${displayMathMatch[1]}${math}`,
          `${displayMathMatch[1]}$$`,
        );
        continue;
      }
    }

    // remark-math requires both `$$` delimiters to sit on their own lines, but
    // models also emit display math as a multi-line block where the opening `$$`
    // is glued to the first formula line and/or the closing `$$` is glued to the
    // end of the last one (`$$x = 1` + `y = 2$$`). Without normalization such a
    // block swallows the following text as math content and renders as garbage.
    const displayMathMultiLine = line.match(/^([ \t]*)\$\$(.+)$/);
    if (displayMathMultiLine) {
      const indent = displayMathMultiLine[1];
      const firstLine = displayMathMultiLine[2].trimEnd();
      // Only treat this as a block opener if no other `$$` is embedded mid-line
      // (e.g. `$$x$$ and text` stays untouched and is rendered as inline math).
      if (firstLine && !firstLine.includes("$$")) {
        const closing = findDisplayMathClose(
          lines,
          index + 1,
          indent,
          unmatchedDisplayMathUntil,
        );
        if (closing) {
          normalized.push(`${indent}$$`, `${indent}${firstLine}`);
          for (let j = index + 1; j < closing.index; j++) {
            normalized.push(indentDisplayMathContent(lines[j], indent));
          }
          if (closing.content) normalized.push(`${indent}${closing.content}`);
          normalized.push(`${indent}$$`);
          index = closing.index;
          continue;
        }
        normalized.push(escapeUnmatchedDisplayMathOpen(line));
        continue;
      }
    }

    // Bare `$$` opener (possibly indented inside a GFM list item). Two problems
    // need fixing: (1) when the closing `$$` is glued to the last content line
    // (e.g. `z = w$$`) remark-math never finds a valid closing fence and swallows
    // the rest of the document; (2) inside a list item, content lines at column 0
    // are lazy continuations that break the math flow. Both are fixed by moving
    // the closing `$$` to its own line and re-indenting lazy content lines.
    // A column-0 block with a properly detached closing `$$` is left untouched
    // (remark-math already parses it correctly).
    const displayMathBareOpen = line.match(/^([ \t]*)\$\$\s*$/);
    if (displayMathBareOpen) {
      const indent = displayMathBareOpen[1];
      const closing = findDisplayMathClose(
        lines,
        index + 1,
        indent,
        unmatchedDisplayMathUntil,
      );
      if (closing && (closing.glued || indent !== "")) {
        normalized.push(`${indent}$$`);
        for (let j = index + 1; j < closing.index; j++) {
          normalized.push(indentDisplayMathContent(lines[j], indent));
        }
        if (closing.content) normalized.push(`${indent}${closing.content}`);
        normalized.push(`${indent}$$`);
        index = closing.index;
        continue;
      }
      if (closing) {
        untouchedCloseAt.add(closing.index);
        normalized.push(line);
        continue;
      }
      normalized.push(escapeUnmatchedDisplayMathOpen(line));
      continue;
    }

    normalized.push(normalizeInlineLine(line));
  }

  return normalized.join(lineBreak);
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

function findBracketDisplayClose(lines: string[], startIndex: number): number {
  for (let index = startIndex; index < lines.length; index++) {
    const line = lines[index];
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

function updateInlineCodeMarker(line: string, initialMarkerSize: number): number {
  let markerSize = initialMarkerSize;
  for (let cursor = 0; cursor < line.length;) {
    if (line[cursor] !== "`") {
      cursor++;
      continue;
    }

    let end = cursor + 1;
    while (line[end] === "`") end++;
    const runSize = end - cursor;
    if (markerSize === 0) markerSize = runSize;
    else if (runSize === markerSize) markerSize = 0;
    cursor = end;
  }
  return markerSize;
}

function normalizeInlineLine(line: string): string {
  if (!line.includes("$") && !line.includes("\\(")) return line;
  return escapeTableMathPipes(normalizeInlineLatexMath(line));
}

// Swap complete code spans for placeholders so their `$`, `|` and `\(` stay verbatim.
function normalizeInlineLineOutsideCode(line: string): string {
  if (!line.includes("$") && !line.includes("\\(")) return line;
  if (line.includes("\uE000")) return line;
  const spans: string[] = [];
  const masked = line.replace(/(`+)[^`][\s\S]*?(?<!`)\1(?!`)/g, (span) => `\uE000${spans.push(span) - 1}\uE000`);
  return normalizeInlineLine(masked).replace(/\uE000(\d+)\uE000/g, (_match, index: string) => spans[Number(index)]);
}

function normalizeInlineLatexMath(line: string): string {
  if (
    /^\s{0,3}\[[^\]]+\]:/.test(line) ||
    /]\s*\(/.test(line) ||
    /<(?:!--|\/?[A-Za-z][^>]*>)/.test(line) ||
    /\b(?:https?|file|mailto):/i.test(line) ||
    /\b[A-Za-z]:\\/.test(line)
  ) {
    return line;
  }

  // `\$` (a literal dollar inside TeX) would close single-dollar math early, so
  // such formulas use `$$`, which remark-math also renders inline mid-line.
  // The same for `$...\$...$`; a TeX command or a tight `$\$25,000$` tells it from prose prices like `$5 or \$6 $`.
  return line.replace(
    /(?<!\\)\\\(((?:\\\$|[^`\r\n$])+?)(?<!\\)\\\)/g,
    (match, math: string) => (!math.trim() ? match : math.includes("$") ? `$$${math}$$` : `$${math}$`),
  ).replace(
    /(?<![\\$])\$(?!\$)((?:\\\$|[^$\r\n])*?\\\$(?:\\\$|[^$\r\n])*?)(?<!\\)\$(?!\$)/g,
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

// Parse YAML frontmatter into a `yaml` node before the math/GFM plugins run, so
// the raw metadata never leaks into the rendered output (without it, the opening
// `---` becomes an <hr> and the closing `---` turns the YAML into a setext heading).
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
export const markdownRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [
  [remarkFrontmatter, ["yaml"]],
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
export const markdownPreviewRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [
  [remarkFrontmatter, ["yaml"]],
  [remarkGfm, remarkGfmOptions],
  remarkLocalFileLinks,
  remarkSplitAutolinkLiterals,
  remarkCurrencySafeMath,
  remarkCjkFriendly,
];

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

function hasRawHastNode(node: HastRoot | HastContent): boolean {
  if (node.type === "raw") return true;
  if ("children" in node) {
    for (const child of node.children) {
      if (hasRawHastNode(child)) return true;
    }
  }
  return false;
}

// Skip parse5 HTML5 reparsing when the HAST contains no raw HTML nodes; rehypeSanitize still runs.
function rehypeRawIfNeeded() {
  const rawTransformer = rehypeRaw();
  return (tree: HastRoot, file: unknown) => {
    if (!hasRawHastNode(tree)) return tree;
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
const katexInnerTransformer = (rehypeKatex as unknown as (options: { throwOnError: boolean; strict: boolean }) => (tree: HastRoot, file: VFile) => void)({
  throwOnError: false,
  strict: false,
});

function renderCachedMathScope(scope: HastElement, key: string, latexLength: number, file: VFile): HastContent[] {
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
  katexInnerTransformer(miniRoot, file ?? new VFile());
  if (cacheable) {
    const stored = miniRoot.children.map(cloneHastNode);
    katexHastCache.set(key, stored);
    if (katexHastCache.size > KATEX_HAST_CACHE_LIMIT) {
      katexHastCache.delete(katexHastCache.keys().next().value!);
    }
  }
  return miniRoot.children;
}

function rehypeCachedKatex() {
  return (tree: HastRoot, file: VFile): void => {
    const walk = (parent: HastRoot | HastElement): void => {
      for (let index = 0; index < parent.children.length; index++) {
        const child = parent.children[index];
        if (child.type !== "element") continue;
        // `<pre><code class="language-math ...">` replaces `<pre>` in display mode, matching rehype-katex.
        if (child.tagName === "pre") {
          const mathChild = child.children.find((inner): inner is HastElement => {
            const classes = mathClassesOf(inner);
            return inner.type === "element" && inner.tagName === "code" && Boolean(classes?.includes("language-math"));
          });
          if (mathChild && child.children.every((inner) => inner === mathChild || (inner.type === "text" && inner.value.trim() === ""))) {
            const classes = mathClassesOf(mathChild)!;
            const text = hastText(child);
            const replacement = renderCachedMathScope(child, `pre\0${classes.join(" ")}\0${text}`, text.length, file);
            parent.children.splice(index, 1, ...replacement);
            index += replacement.length - 1;
            continue;
          }
        }
        const classes = mathClassesOf(child);
        if (classes) {
          const text = hastText(child);
          const replacement = renderCachedMathScope(child, `${child.tagName}\0${classes.join(" ")}\0${text}`, text.length, file);
          parent.children.splice(index, 1, ...replacement);
          index += replacement.length - 1;
          continue;
        }
        walk(child);
      }
    };
    walk(tree);
  };
}

export const markdownRehypePlugins: ReactMarkdownOptions["rehypePlugins"] = [
  rehypeRawIfNeeded,
  [rehypeSanitize, markdownSanitizeSchema],
  rehypeDisplayMathSource,
  rehypeCachedKatex,
];

export const markdownPreviewRehypePlugins: ReactMarkdownOptions["rehypePlugins"] = [
  rehypeRawIfNeeded,
  [rehypeSanitize, markdownSanitizeSchema],
  rehypeCachedKatex,
];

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
  const cacheKey = cacheable ? `${variant}:${urlMode}:${markdown}` : "";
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
  if (cacheable) {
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
