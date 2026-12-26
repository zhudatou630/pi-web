// Pure helpers for @ file autocomplete and the file explorer's search.
// @ triggers at line start or after whitespace, entries are ranked by
// exact / stem / prefix / extension / word-boundary / substring / bounded
// word-start abbreviation, and completions insert "relative/path ".
//
// The `@` only opens the menu and never stays in the text: models copy it into
// tool paths, and pi's file tools take a path as given since 1.11.0.

import { splitAtPath } from "./at-path";
import { compareFileNames } from "./file-tree-sort";

export interface AtQueryMatch {
  /** Index of the token in the text: its "@", or the path once a picked row removed it */
  start: number;
  /** Text typed after the "@" (quotes stripped); may be empty */
  query: string;
  /** True when the token uses the "..." quoted form */
  quoted: boolean;
  /** What a picked row inserted, so the menu can go on without an `@`. */
  folder?: {
    /** The text before the token */
    before: string;
    /** What the row inserted, up to the caret */
    inserted: string;
  };
}

export interface FileIndexEntry {
  /**
   * The path to insert. Index entries are relative to the session cwd,
   * "/"-separated, no trailing slash; a listed directory's entries keep the
   * typed prefix (`../`, `~/`, `/abs/`, `C:\Users\`).
   */
  path: string;
  isDir: boolean;
  /** True when hidden from git's standard listing (.gitignore) but visible in Files */
  ignored?: boolean;
}

/**
 * Detect an @ file token immediately before the cursor. The @ must be at the
 * start of the text or preceded by whitespace (same rule as the TUI), so
 * emails like foo@bar never trigger. Supports the in-progress quoted form
 * @"my dir/fi so drill-down into space-containing paths keeps working.
 */
export function extractAtQuery(textBeforeCursor: string): AtQueryMatch | null {
  const quoted = /(?:^|\s)@"([^"\n]*)$/.exec(textBeforeCursor);
  if (quoted) {
    return {
      start: textBeforeCursor.length - (quoted[1].length + 2),
      query: quoted[1],
      quoted: true,
    };
  }
  const plain = /(?:^|\s)@([^\s"]*)$/.exec(textBeforeCursor);
  if (plain) {
    return {
      start: textBeforeCursor.length - (plain[1].length + 1),
      query: plain[1],
      quoted: false,
    };
  }
  return null;
}

/**
 * The file token before the caret: the path a row just inserted while the text
 * still continues it, else an @ token. The path is left as soon as it or the
 * text before it changes, or the token ends.
 */
export function nextAtQuery(previous: AtQueryMatch | null, text: string, caret: number): AtQueryMatch | null {
  const beforeCaret = text.slice(0, caret);
  const folder = previous?.folder;
  // A picked file with spaces ends in its closing quote; the token goes on with that quote or without it.
  const opened = folder?.inserted.replace(/(.)"$/, "$1");
  if (folder && beforeCaret.startsWith(`${folder.before}${opened}`)) {
    const typed = beforeCaret.slice(folder.before.length);
    const token = typed === folder.inserted ? opened ?? typed : typed;
    const quoted = token.startsWith('"');
    if (quoted ? /^"[^"\n]*$/.test(token) : /^[^\s"]*$/.test(token)) {
      return { start: folder.before.length, query: quoted ? token.slice(1) : token, quoted, folder };
    }
  }
  return extractAtQuery(beforeCaret);
}

/** End of the text a confirmed suggestion replaces: the caret, or past the closing quote right after it. */
export function atReplaceEnd(query: AtQueryMatch, text: string, caret: number): number {
  // With the caret already past the closing quote, a quote after it belongs to other text.
  const closed = query.query !== "" && text[caret - 1] === '"';
  return caret + (query.quoted && !closed && text[caret] === '"' ? 1 : 0);
}

function pathDepth(p: string): number {
  let depth = 0;
  for (let i = 0; i < p.length; i++) {
    if (p.charCodeAt(i) === 47) depth++;
  }
  return depth;
}

const PATH_COLLATOR = new Intl.Collator();

interface EntryMetaCache {
  lowerPaths: readonly string[];
  depths: Uint16Array;
}

/**
 * Per-array lowercased paths and depths. Callers must treat `entries` and each
 * `entry.path` as immutable once passed to `filterFileEntries` (create a fresh
 * array when a file listing changes).
 */
const entryMetaCache = new WeakMap<readonly FileIndexEntry[], EntryMetaCache>();

function getEntryMeta(entries: readonly FileIndexEntry[]): EntryMetaCache {
  const existing = entryMetaCache.get(entries);
  if (existing) return existing;
  const lowerPaths = new Array<string>(entries.length);
  const depths = new Uint16Array(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    const p = entries[i].path;
    lowerPaths[i] = p.toLowerCase();
    depths[i] = pathDepth(p);
  }
  const meta: EntryMetaCache = { lowerPaths, depths };
  entryMetaCache.set(entries, meta);
  return meta;
}

/**
 * Build the entry list from the server's flat file list, deriving directory
 * entries from file paths (plus optional empty directories). Base order puts
 * non-ignored entries first, then shallow-first and alphabetical.
 */
export function buildEntriesFromFiles(
  files: string[],
  extraDirs?: readonly string[],
  ignoredPaths?: ReadonlySet<string>,
): FileIndexEntry[] {
  // Value is true while every path seen under this directory is git-ignored.
  const dirs = new Map<string, boolean>();
  const addAncestors = (p: string, isIgnored: boolean) => {
    let idx = p.indexOf("/");
    while (idx !== -1) {
      const dir = p.slice(0, idx);
      const prev = dirs.get(dir);
      if (prev === undefined) dirs.set(dir, isIgnored);
      else if (prev && !isIgnored) dirs.set(dir, false);
      idx = p.indexOf("/", idx + 1);
    }
  };
  for (const f of files) {
    if (!f) continue;
    addAncestors(f, ignoredPaths?.has(f) === true);
  }
  if (extraDirs) {
    for (const d of extraDirs) {
      if (!d) continue;
      const isIgnored = ignoredPaths?.has(d) === true;
      addAncestors(d, isIgnored);
      const prev = dirs.get(d);
      if (prev === undefined) dirs.set(d, isIgnored);
      else if (prev && !isIgnored) dirs.set(d, false);
    }
  }
  const decorated: Array<{ entry: FileIndexEntry; ignored: number; depth: number }> = [];
  for (const [d, isIgnored] of dirs) {
    const entry: FileIndexEntry = isIgnored ? { path: d, isDir: true, ignored: true } : { path: d, isDir: true };
    decorated.push({ entry, ignored: isIgnored ? 1 : 0, depth: pathDepth(d) });
  }
  for (const f of files) {
    if (!f) continue;
    const isIgnored = ignoredPaths?.has(f) === true;
    const entry: FileIndexEntry = isIgnored ? { path: f, isDir: false, ignored: true } : { path: f, isDir: false };
    decorated.push({ entry, ignored: isIgnored ? 1 : 0, depth: pathDepth(f) });
  }
  decorated.sort((a, b) => a.ignored - b.ignored
    || a.depth - b.depth
    || PATH_COLLATOR.compare(a.entry.path, b.entry.path));
  const entries = new Array<FileIndexEntry>(decorated.length);
  for (let i = 0; i < decorated.length; i += 1) entries[i] = decorated[i].entry;
  return entries;
}

function isWordStart(raw: string, i: number): boolean {
  if (i === 0) return true;
  const prev = raw.charCodeAt(i - 1);
  if (prev === 47 || prev === 45 || prev === 95 || prev === 46 || prev === 32) return true;
  const cur = raw.charCodeAt(i);
  // CamelCase boundary: chatInput -> I, or HTMLPreview -> P.
  if (cur >= 65 && cur <= 90) {
    if (prev >= 97 && prev <= 122) return true;
    if (i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 97 && next <= 122) return true;
    }
  }
  return false;
}

function hasWordBoundarySubstring(raw: string, lower: string, needle: string): boolean {
  let idx = lower.indexOf(needle);
  while (idx !== -1) {
    if (isWordStart(raw, idx)) return true;
    idx = lower.indexOf(needle, idx + 1);
  }
  return false;
}

// Reused scratch buffers avoid per-entry allocations on common query lengths.
let dpMatched = new Uint8Array(64);
let dpJust = new Uint8Array(64);

/**
 * Subsequence match where every non-contiguous jump must land on a word start
 * in `rawHay`. Keeps abbreviations like "chinp" -> "ChatInput.tsx" while
 * rejecting random letter scatter like "html" -> "AppShell.terminal.test.mjs".
 */
function boundarySubsequence(needle: string, lowerHay: string, rawHay: string): boolean {
  const n = needle.length;
  const m = lowerHay.length;
  if (n === 0) return true;
  if (n > m) return false;
  if (n + 1 > dpMatched.length) {
    dpMatched = new Uint8Array(n + 1);
    dpJust = new Uint8Array(n + 1);
  } else {
    dpMatched.fill(0, 0, n + 1);
    dpJust.fill(0, 0, n + 1);
  }
  dpMatched[0] = 1;
  for (let j = 0; j < m; j++) {
    const ch = lowerHay.charCodeAt(j);
    const ws = isWordStart(rawHay, j);
    for (let i = n; i >= 1; i--) {
      if (ch === needle.charCodeAt(i - 1) && (dpJust[i - 1] === 1 || (ws && dpMatched[i - 1] === 1))) {
        dpJust[i] = 1;
        dpMatched[i] = 1;
      } else {
        dpJust[i] = 0;
      }
    }
    dpJust[0] = 0;
  }
  return dpMatched[n] === 1;
}

interface PreparedToken {
  text: string;
  hasSlash: boolean;
  /** Pre-split segments for non-trailing-slash path tokens; null if segment matching cannot apply. */
  segments: readonly string[] | null;
}

function prepareToken(token: string): PreparedToken {
  const hasSlash = token.includes("/");
  if (!hasSlash || token.endsWith("/")) {
    return { text: token, hasSlash, segments: null };
  }
  const parts = token.split("/").filter(Boolean);
  return { text: token, hasSlash, segments: parts.length > 0 ? parts : null };
}

function matchPathSegments(rawPath: string, lowerPath: string, qParts: readonly string[]): boolean {
  const rawParts = rawPath.split("/");
  const lowerParts = lowerPath.split("/");
  if (qParts.length > lowerParts.length) return false;
  let pIdx = 0;
  for (let qIdx = 0; qIdx < qParts.length; qIdx++) {
    const q = qParts[qIdx];
    let found = false;
    while (pIdx < lowerParts.length) {
      const lp = lowerParts[pIdx];
      const rp = rawParts[pIdx];
      pIdx++;
      if (lp.includes(q) || (q.length >= 2 && boundarySubsequence(q, lp, rp))) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function scoreSingleToken(entry: FileIndexEntry, lowerPath: string, token: PreparedToken): number {
  const { text, hasSlash, segments } = token;
  if (hasSlash) {
    if (lowerPath === text) return 100;
    if (lowerPath.startsWith(text)) return 85;
    if (lowerPath.includes(text)) return 55;
    if (segments && matchPathSegments(entry.path, lowerPath, segments)) return 25;
    return 0;
  }

  const slash = lowerPath.lastIndexOf("/");
  const lowerName = slash === -1 ? lowerPath : lowerPath.slice(slash + 1);
  const rawName = slash === -1 ? entry.path : entry.path.slice(slash + 1);
  if (lowerName === text) return 100;

  const dot = lowerName.lastIndexOf(".");
  if (!entry.isDir && dot > 0 && lowerName.slice(0, dot) === text) return 95;
  if (lowerName.startsWith(text)) return 85;
  if (
    !entry.isDir
    && dot > 0
    && (lowerName.slice(dot + 1) === text || (text.charCodeAt(0) === 46 && lowerName.endsWith(text)))
  ) {
    return 75;
  }
  if (hasWordBoundarySubstring(rawName, lowerName, text)) return 65;
  if (lowerName.includes(text)) return 55;
  if (slash !== -1) {
    const dirPath = lowerPath.slice(0, slash);
    if (dirPath === text || dirPath.startsWith(text) || dirPath.includes(`/${text}`)) return 40;
    if (dirPath.includes(text)) return 35;
  }
  if (text.length >= 2 && boundarySubsequence(text, lowerName, rawName)) return 25;
  return 0;
}

function scoreEntry(
  entry: FileIndexEntry,
  lowerPath: string,
  queryToken: PreparedToken,
  tokens: readonly PreparedToken[],
): number {
  let score = scoreSingleToken(entry, lowerPath, queryToken);
  if (score === 0 && tokens.length > 1) {
    let sum = 0;
    let max = 0;
    for (let i = 0; i < tokens.length; i++) {
      const s = scoreSingleToken(entry, lowerPath, tokens[i]);
      if (s === 0) return 0;
      sum += s;
      if (s > max) max = s;
    }
    score = Math.round((max + sum / tokens.length) / 2);
  }
  if (entry.isDir && score > 0) score += 10;
  return score;
}

/** What `/api/file-index/browse` answers: one directory's entries under the typed prefix. */
export interface PathListingResponse {
  entries?: FileIndexEntry[];
  /** True when more entries matched than the server lists. */
  truncated?: boolean;
}

/**
 * One directory's listing for the @ menu: entries whose name (the part after
 * `displayBase`) matches the segment begun, by the same name ladder as the
 * index, folders first, then the better match, then by name. An empty segment
 * keeps every entry. Names only: a listing never matches across the prefix.
 */
export function filterPathEntries(
  entries: readonly FileIndexEntry[],
  displayBase: string,
  segment: string,
): FileIndexEntry[] {
  const token = prepareToken(segment.toLowerCase());
  const hits: Array<{ entry: FileIndexEntry; name: string; score: number }> = [];
  for (const entry of entries) {
    const name = entry.path.slice(displayBase.length);
    const score = token.text ? scoreSingleToken({ path: name, isDir: false }, name.toLowerCase(), token) : 1;
    if (score > 0) hits.push({ entry, name, score });
  }
  hits.sort((a, b) => Number(b.entry.isDir) - Number(a.entry.isDir)
    || b.score - a.score
    || compareFileNames(a.name, b.name));
  return hits.map((hit) => hit.entry);
}

/**
 * While a path query's own listing is in flight: the previous listing of the
 * same directory narrowed by the segment begun, so typing on never blanks the
 * menu. Another directory or no earlier listing gives nothing.
 */
export function narrowPathListing(
  query: string,
  last: { query: string; data: PathListingResponse } | null,
): FileIndexEntry[] {
  const begun = splitAtPath(query);
  const listed = last && splitAtPath(last.query);
  if (!begun || !listed || !last || listed.displayBase !== begun.displayBase) return [];
  return filterPathEntries(last.data.entries ?? [], begun.displayBase, begun.namePrefix);
}

export const AT_RESULT_LIMIT = 20;
export const EXPLORER_RESULT_LIMIT = 200;

export function filterFileEntries(
  entries: readonly FileIndexEntry[],
  query: string,
  limit: number = AT_RESULT_LIMIT,
): FileIndexEntry[] {
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return entries.slice(0, limit);
  const trimmed = lowerQuery.trim();
  if (!trimmed && !lowerQuery.includes(" ")) return entries.slice(0, limit);
  const queryToken = prepareToken(lowerQuery);
  const tokens = trimmed.includes(" ") || trimmed.includes("\t")
    ? trimmed.split(/\s+/).filter(Boolean).map(prepareToken)
    : [];

  type Hit = { entry: FileIndexEntry; score: number; ignored: number; depth: number; index: number };
  const compare = (a: Hit, b: Hit) => b.score - a.score
    || a.ignored - b.ignored
    || a.depth - b.depth
    || a.entry.path.length - b.entry.path.length
    || PATH_COLLATOR.compare(a.entry.path, b.entry.path)
    || a.index - b.index;
  limit = Math.trunc(limit);
  if (!limit) return [];
  const { lowerPaths, depths } = getEntryMeta(entries);
  // Negative slice limits are relative to the final number of hits.
  const bounded = limit > 0 && limit < entries.length;
  const hits: Hit[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const score = scoreEntry(entry, lowerPaths[index], queryToken, tokens);
    if (!score) continue;
    const hit = { entry, score, ignored: entry.ignored ? 1 : 0, depth: depths[index], index };
    if (!bounded || hits.length < limit) {
      hits.push(hit);
      // Worst-first order is a valid max-heap: its root is the cutoff.
      if (bounded && hits.length === limit) hits.sort((a, b) => compare(b, a));
      continue;
    }
    if (compare(hit, hits[0]) >= 0) continue;
    let i = 0;
    for (let child = 1; child < limit; child = 2 * i + 1) {
      if (child + 1 < limit && compare(hits[child + 1], hits[child]) > 0) child++;
      if (compare(hit, hits[child]) >= 0) break;
      hits[i] = hits[child];
      i = child;
    }
    hits[i] = hit;
  }
  return hits.sort(compare).slice(0, limit).map((hit) => hit.entry);
}

export interface AtInsertion {
  /** Text that replaces the @token */
  text: string;
  /** Caret position relative to the start of `text` after insertion */
  cursorOffset: number;
}

/**
 * A path as the prompt text holds it: quoted when it has spaces. One that
 * starts the prompt must not read as a command, so `!date` becomes `./!date`
 * and `/export`, a file directly under the root, is quoted.
 */
function pathText(path: string, forceQuotes = false): string {
  const text = path.startsWith("!") ? `./${path}` : path;
  return forceQuotes || /\s/.test(text) || /^\/[^/]+$/.test(text) ? `"${text}"` : text;
}

/**
 * Replacement for the @token when a suggestion is confirmed. Mirrors the
 * TUI's buildCompletionValue/applyCompletion, which drop the `@`:
 * - Files close the token: "path " (quoted when the path contains spaces),
 *   caret after the trailing space.
 * - Directories keep the menu open for drill-down (`nextAtQuery()`): "dir/"
 *   with no trailing space. Quoted directories are inserted CLOSED ("my dir/")
 *   with the caret placed before the closing quote, so both further typing and
 *   manual completion keep the token well-formed.
 */
export function buildAtInsertText(entryPath: string, isDir: boolean, forceQuotes = false): AtInsertion {
  const text = pathText(isDir ? `${entryPath}/` : entryPath, forceQuotes);
  if (isDir) return { text, cursorOffset: text.endsWith('"') ? text.length - 1 : text.length };
  return { text: `${text} `, cursorOffset: text.length + 1 };
}

/**
 * Closed mention for one-shot inserts (e.g. the file explorer's Mention
 * button). Unlike buildAtInsertText there is no drill-down: directories are
 * closed too, with a trailing "/" and a trailing space.
 */
export function buildAtMentionText(entryPath: string, isDir: boolean): string {
  return `${pathText(isDir ? `${entryPath}/` : entryPath)} `;
}

export function buildFileAtMentionsText(entryPaths: string[]): string {
  return entryPaths.map((entryPath) => buildAtMentionText(entryPath, false)).join("");
}
