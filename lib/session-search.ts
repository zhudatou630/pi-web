import { getGlobalSingleton } from "./server-singleton";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { SessionInfo } from "./types";
import { stripAnsi } from "./ansi";
import { getFileName } from "./file-paths";
import { getSessionDisplayTitle } from "./session-display-title";
import { isUnnamedSideChat } from "./session-family";
import { SIDE_CHAT_TYPE } from "./side-chat";
import { skillExpansionToCommand } from "./slash-display";
import { truncateText, truncateTextStart } from "./truncate-text";
import { workspaceKeyOf } from "./workspace-key";

const MAX_RESULTS = 30;
// Also what bounds a single line: a pasted image is megabytes of base64.
const MAX_FILE_BYTES = 64 * 1024 * 1024;
// Only a cold cache comes near this: the first search after a start.
const TIME_BUDGET_MS = 10_000;
// The newest sessions are searched whether or not the cache can hold them. Past these, a full
// cache ends the search: what it cannot keep would be read from disk again on every keystroke.
const ALWAYS_SEARCHED = 500;
const CACHE_UNITS = 32 * 1024 * 1024;

interface SearchMessage {
  entryId?: string;
  /** False when superseded by a newer in-session branch. */
  active: boolean;
  /** False for history copied into a fork before the fork's own header timestamp. */
  ownInFork: boolean;
  blocks: { text: string; blockIndex: number }[];
}

// ctime and inode catch a same-size rewrite that restored the old mtime, as lib/session-reader.ts does.
type FileStamp = { size: number; mtimeMs: number; ctimeMs: number; ino: number };

interface CachedTranscript {
  stamp: FileStamp;
  side: boolean;
  ownText: boolean;
  messages: SearchMessage[];
  units: number;
}

const cache = getGlobalSingleton("__piSessionSearchCache", () => ({
  entries: new Map<string, CachedTranscript>(), ranks: new Map<string, number>(), units: 0,
}));

export interface SessionSearchResult {
  session: SessionInfo;
  entryId?: string;
  blockIndex?: number;
  titleOnly?: boolean;
  before: string;
  match: string;
  after: string;
}

export interface SessionSearchResponse {
  results: SessionSearchResult[];
  truncated: boolean;
}

export interface SessionSearchOptions {
  projectNames?: Readonly<Record<string, string>>;
}

// Quotes delimit a phrase only at a term boundary; embedded quotes stay literal.
export function sessionSearchTerms(query: string): string[] {
  const terms = Array.from(query.matchAll(/"([^"]*)(?:"|$)|(\S+)/g), (match) => match[1] ?? match[2]).filter(Boolean);
  return [...new Set(terms.length ? terms : [query])];
}

async function fileStamp(path: string): Promise<FileStamp | undefined> {
  const stamp = await stat(path).catch(() => undefined);
  return stamp?.isFile() ? { size: stamp.size, mtimeMs: stamp.mtimeMs, ctimeMs: stamp.ctimeMs, ino: stamp.ino } : undefined;
}

function sameStamp(before: FileStamp, after: FileStamp | undefined) {
  return before.size === after?.size && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs && before.ino === after.ino;
}

function dropCached(path: string) {
  const entry = cache.entries.get(path);
  if (!entry) return;
  cache.entries.delete(path);
  cache.units -= entry.units;
}

/** Returns false when newer sessions leave no room for this one: the cache is full. */
function rememberTranscript(path: string, entry: CachedTranscript): boolean {
  // A newer listing can prune this path while its read is in flight.
  const rank = cache.ranks.get(path);
  if (rank === undefined) return true;
  let excess = cache.units - (cache.entries.get(path)?.units ?? 0) + entry.units - CACHE_UNITS;
  if (excess > 0) {
    // Evict oldest first, and only if older entries alone can make enough room.
    const victims: string[] = [];
    const older = [...cache.ranks].slice(rank + 1).reverse();
    for (const [candidate] of older) {
      const cached = cache.entries.get(candidate);
      if (!cached) continue;
      victims.push(candidate);
      excess -= cached.units;
      if (excess <= 0) break;
    }
    if (excess > 0) return false;
    for (const victim of victims) dropCached(victim);
  }
  dropCached(path);
  cache.entries.set(path, entry);
  cache.units += entry.units;
  return true;
}

// Not readline: it also splits on U+2028/U+2029, which JSON strings hold unescaped.
async function* readLines(stream: AsyncIterable<string>): AsyncGenerator<string> {
  let pending = "";
  for await (const chunk of stream) {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      yield pending + chunk.slice(start, end);
      pending = "";
      start = end + 1;
    }
    pending += chunk.slice(start);
  }
  if (pending) yield pending;
}

// Only Pi's compact entry prefix: nested links and escaped ids need JSON.parse.
const LINE_LINK_RE = /^\{"type":"([^"\\]+)","id":"([^"\\]+)","parentId":(?:"([^"\\]+)"|null)(?:,"timestamp":"[^"\\]+")?,/;

function hasNoSearchableText(line: string, offset: number): boolean {
  if (!line.endsWith("}}")) return false;
  if (line.startsWith('"message":{"role":"toolResult"', offset)) return true;
  // A text block may follow a tool call. Escaped keys or values are ambiguous.
  return line.startsWith('"message":{"role":"assistant","content":[', offset)
    && !/"type"\s*:\s*"text"/.test(line) && !line.includes("\\u");
}

function stripForkTitleEnvelope(title: string): string {
  return title.replace(/^(?:Fork: |分叉：)/, "").replace(/ · [0-9a-f]{4}$/, "");
}

function markActiveBranch(
  messages: SearchMessage[],
  parentById: Map<string, string | null>,
  lastEntryId: string | undefined,
  hasBranches: boolean,
): void {
  if (!hasBranches || !lastEntryId || messages.length === 0) return;
  const activeIds = new Set<string>();
  let cur: string | null | undefined = lastEntryId;
  while (cur && !activeIds.has(cur)) {
    activeIds.add(cur);
    cur = parentById.get(cur);
  }
  for (const msg of messages) {
    if (msg.entryId && parentById.has(msg.entryId) && !activeIds.has(msg.entryId)) {
      msg.active = false;
    }
  }
}

function buildMessageSnippet(
  session: SessionInfo,
  message: SearchMessage,
  text: string,
  matchers: readonly RegExp[],
  navigable: boolean,
): SessionSearchResult | undefined {
  const match = matchers.map((matcher) => matcher.exec(text)).find(Boolean);
  if (!match) return undefined;
  const start = match.index;
  const end = start + match[0].length;
  let blockOffset = 0;
  const matchedBlock = message.blocks.find((block) => {
    const blockEnd = blockOffset + block.text.length;
    blockOffset = blockEnd + 1;
    return start <= blockEnd;
  });
  return {
    session,
    ...(navigable && message.entryId !== undefined ? { entryId: message.entryId } : {}),
    ...(navigable ? { blockIndex: matchedBlock!.blockIndex } : {}),
    before: (start > 80 ? "…" : "") + truncateTextStart(text.slice(0, start), 80).replace(/\s+/g, " ").trimStart(),
    match: match[0].replace(/\s+/g, " "),
    after: truncateText(text.slice(end), 80).replace(/\s+/g, " ").trimEnd() + (end + 80 < text.length ? "…" : ""),
  };
}

function buildTitleHit(session: SessionInfo, title: string, matchers: readonly RegExp[]): SessionSearchResult | undefined {
  const hit = matchers.map((matcher) => matcher.exec(title)).find(Boolean);
  if (!hit) return undefined;
  return {
    session,
    titleOnly: true,
    before: title.slice(0, hit.index),
    match: hit[0],
    after: title.slice(hit.index + hit[0].length),
  };
}

interface CandidateMeta {
  session: SessionInfo;
  index: number;
  side: boolean;
  dedupeFork: boolean;
  displayTitle: string;
  /** Zero when a fork merely carries its live parent's default forked title. */
  titleHitCount: number;
  basePending: RegExp[];
  contentMatchers: RegExp[];
  fullTitleMatch: boolean;
}

// Scan sessions with relevance tiers (3: title match across full catalog,
// 2: single-message hit covering all content terms, 1: cross-message hit on
// the active branch), excluding subagent and routine-only sessions.
export async function searchSessionContents(
  sessions: readonly SessionInfo[],
  query: string,
  requestSignal?: AbortSignal,
  options?: SessionSearchOptions,
): Promise<SessionSearchResponse> {
  const response: SessionSearchResponse = { results: [], truncated: false };
  const needle = query.trim();
  if (!needle) return response;
  if (needle.length > 200) throw new RangeError("Search query exceeds 200 characters");
  // Escape every operator: this is literal search, with offsets in the original text.
  const matchers = sessionSearchTerms(needle).map((term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  const deadline = Date.now() + TIME_BUDGET_MS;
  const timeout = AbortSignal.timeout(TIME_BUDGET_MS);
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  const isExpired = () => signal.aborted || Date.now() >= deadline;
  const candidates = sessions
    .filter((session) => (
      !session.transient
      && Boolean(session.path)
      && session.relation?.kind !== "subagent"
      && !session.routineRunOnly
    ))
    .sort((a, b) => b.modified.localeCompare(a.modified));
  const candidateById = new Map(candidates.map((s) => [s.id, s]));

  if (!signal.aborted) {
    const ranks = new Map<string, number>();
    for (const { path } of candidates) if (!ranks.has(path)) ranks.set(path, ranks.size);
    cache.ranks = ranks;
    for (const path of cache.entries.keys()) if (!ranks.has(path)) dropCached(path);
  }
  if (signal.aborted) {
    response.truncated = true;
    return response;
  }

  // Precompute in-memory title & project metadata across the full catalog so a
  // slow cold body scan never drops known title matches.
  const metas: CandidateMeta[] = candidates.map((session, index) => {
    const side = session.relation?.kind === "side";
    const parent = session.relation?.kind === "fork" && session.parentSessionId
      ? candidateById.get(session.parentSessionId)
      : undefined;
    const dedupeFork = Boolean(parent);
    const displayTitle = side ? (isUnnamedSideChat(session.name) ? "" : session.name!) : getSessionDisplayTitle(session);
    const parentTitle = parent ? getSessionDisplayTitle(parent) : "";
    const inheritedForkTitle = Boolean(
      parent && stripForkTitleEnvelope(displayTitle) === stripForkTitleEnvelope(parentTitle),
    );

    let projectText = "";
    if (matchers.length > 1) {
      const alias = options?.projectNames?.[workspaceKeyOf(session)];
      const dirName = getFileName(session.projectRoot ?? session.cwd);
      projectText = alias && alias !== dirName ? `${alias}\n${dirName}` : dirName;
    }

    const matchedInTitle = displayTitle ? matchers.filter((m) => m.test(displayTitle)) : [];
    const ownTitleHit = matchedInTitle.length > 0
      && (!inheritedForkTitle || matchedInTitle.some((m) => !m.test(parentTitle)));
    const titleHitCount = ownTitleHit ? matchedInTitle.length : 0;
    const basePending = matchers.filter((m) => !(ownTitleHit && matchedInTitle.includes(m)) && !(projectText && m.test(projectText)));
    const nonProject = matchers.filter((m) => !(projectText && m.test(projectText)));
    const contentMatchers = nonProject.length > 0 ? nonProject : matchers;
    const fullTitleMatch = titleHitCount > 0 && basePending.length === 0;

    return {
      session,
      index,
      side,
      dedupeFork,
      displayTitle,
      titleHitCount,
      basePending,
      contentMatchers,
      fullTitleMatch,
    };
  });

  const hitsByIndex = new Map<number, { tier: number; index: number; result: SessionSearchResult }>();
  let seededTier3Count = 0;

  // Seed non-side full-title matches across the entire catalog before touching disk.
  for (const meta of metas) {
    if (!meta.side && meta.fullTitleMatch) {
      if (seededTier3Count < MAX_RESULTS) {
        const hit = buildTitleHit(meta.session, meta.displayTitle, matchers);
        if (hit) {
          hitsByIndex.set(meta.index, { tier: 3, index: meta.index, result: hit });
          seededTier3Count++;
        }
      } else {
        response.truncated = true;
      }
    }
  }

  // Counts of confirmed hits strictly earlier than the current `index`.
  let earlierTier3 = 0;
  let earlierTier2Plus = 0;

  let cacheFull = false;
  for (let index = 0; index < metas.length; index++) {
    const meta = metas[index];
    const { session, side, dedupeFork, displayTitle, titleHitCount, basePending, contentMatchers, fullTitleMatch } = meta;

    if (cacheFull || isExpired()) {
      response.truncated = true;
      break;
    }
    if (earlierTier3 >= MAX_RESULTS) {
      response.truncated = true;
      break;
    }
    if (!fullTitleMatch && earlierTier2Plus >= MAX_RESULTS) {
      response.truncated = true;
      if (hitsByIndex.get(index)?.tier === 3) {
        earlierTier3++;
        earlierTier2Plus++;
      }
      continue;
    }

    let ownText = !side;
    const stamp = await fileStamp(session.path);
    let cached = cache.entries.get(session.path);
    if (cached && (cached.side !== side || !sameStamp(cached.stamp, stamp))) {
      dropCached(session.path);
      cached = undefined;
    }

    let messages: SearchMessage[] = [];
    let capped = false;
    let abortedOrTimedOut = false;

    if (cached) {
      if (isExpired()) {
        response.truncated = true;
        break;
      }
      ownText = cached.ownText;
      messages = cached.messages;
    } else {
      const stream = createReadStream(session.path, { encoding: "utf8", end: MAX_FILE_BYTES - 1, signal });
      const baseUnits = 64 + session.path.length;
      let canCache = Boolean(stamp && stamp.size < MAX_FILE_BYTES);
      let units = baseUnits;
      let forkHeaderTs: string | undefined;
      let sawHeader = false;
      const parentById = new Map<string, string | null>();
      const seenParents = new Set<string>();
      let lastEntryId: string | undefined;
      let hasBranches = false;

      const trackLink = (id: unknown, parentId: unknown) => {
        if (typeof id !== "string" || !id || (typeof parentId !== "string" && parentId !== null)) return;
        const parentKey = parentId ?? "\0root";
        if (seenParents.has(parentKey)) hasBranches = true;
        else seenParents.add(parentKey);
        parentById.set(id, parentId);
        lastEntryId = id;
      };

      try {
        for await (const line of readLines(stream)) {
          if (isExpired()) {
            canCache = false;
            abortedOrTimedOut = true;
            response.truncated = true;
            break;
          }
          const link = LINE_LINK_RE.exec(line);
          if (link && ((!ownText && link[1] !== "custom_message")
            || (link[1] === "message" && hasNoSearchableText(line, link[0].length)))) {
            trackLink(link[2], link[3] ?? null);
            continue;
          }
          let entry;
          try { entry = JSON.parse(line); } catch { canCache = false; continue; }
          if (!sawHeader && entry?.type === "session") {
            sawHeader = true;
            if (typeof entry.timestamp === "string") forkHeaderTs = entry.timestamp;
            continue;
          }
          trackLink(entry?.id, entry?.parentId);
          if (side && entry?.type === "custom_message" && entry.customType === SIDE_CHAT_TYPE) {
            // A nested side chat starts over at its last boundary.
            ownText = true;
            messages = [];
            units = baseUnits;
            continue;
          }
          if (!ownText || entry?.type !== "message" || !["user", "assistant"].includes(entry.message?.role)) continue;
          const content: unknown = entry.message.content;
          const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
          const cleanBlock = entry.message.role === "assistant"
            ? stripAnsi
            : (value: string) => skillExpansionToCommand(value) ?? value;
          const textBlocks = blocks.flatMap((block, blockIndex) => (
            block?.type === "text" && typeof block.text === "string"
              ? [{ text: cleanBlock(block.text as string), blockIndex }]
              : []
          ));
          if (!textBlocks.length) continue;
          const ownInFork = !forkHeaderTs || typeof entry.timestamp !== "string" || entry.timestamp >= forkHeaderTs;
          const message: SearchMessage = {
            entryId: typeof entry.id === "string" ? entry.id : undefined,
            active: true,
            ownInFork,
            blocks: textBlocks,
          };
          messages.push(message);
          if (canCache) {
            units += 64 + (message.entryId?.length ?? 0) + textBlocks.reduce((acc, block) => acc + 16 + block.text.length, 0);
            if (units > CACHE_UNITS) canCache = false;
          }
        }
      } catch {
        // Missing/unreadable files and interrupted reads must not hide other results.
        canCache = false;
        response.truncated = true;
      } finally {
        capped = stream.bytesRead >= MAX_FILE_BYTES;
        if (!stream.readableEnded || (stamp && stream.bytesRead !== stamp.size) || capped) canCache = false;
        stream.destroy();
      }

      markActiveBranch(messages, parentById, lastEntryId, hasBranches);

      // Do not publish text from a file that changed while the stream was open.
      if (canCache && stamp && !signal.aborted) {
        const after = await fileStamp(session.path);
        if (!signal.aborted && sameStamp(stamp, after)) {
          const stored = rememberTranscript(session.path, { stamp, side, ownText, messages, units });
          // One of the newest is read every time anyway, and smaller, older sessions may still fit.
          if (!stored && index >= ALWAYS_SEARCHED) cacheFull = true;
        }
      }
    }

    let activePending = basePending;
    let activeOwnHit = titleHitCount > 0;
    let bestActive: { message: SearchMessage; text: string; coversAllContent: boolean; contentHits: number } | undefined;
    let bestSelfContained: { message: SearchMessage; text: string } | undefined;

    for (const message of messages) {
      if (isExpired()) {
        abortedOrTimedOut = true;
        response.truncated = true;
        break;
      }
      if (dedupeFork && !message.ownInFork) continue;
      const text = message.blocks.length === 1
        ? message.blocks[0].text
        : message.blocks.map((block) => block.text).join("\n");

      let anyHit = false;
      for (const matcher of matchers) {
        if (matcher.test(text)) { anyHit = true; break; }
      }
      if (!anyHit) continue;

      if ((!bestSelfContained || (!bestSelfContained.message.active && message.active)) && basePending.every((m) => m.test(text))) {
        bestSelfContained = { message, text };
      }
      if (!message.active) continue;

      activeOwnHit = true;
      if (activePending.length) activePending = activePending.filter((matcher) => !matcher.test(text));
      let contentHits = 0;
      for (const matcher of contentMatchers) {
        if (matcher.test(text)) contentHits++;
      }
      const coversAllContent = contentHits === contentMatchers.length;
      const rank = (coversAllContent ? 10_000 : 0) + contentHits;
      const bestRank = bestActive ? (bestActive.coversAllContent ? 10_000 : 0) + bestActive.contentHits : -1;
      if (rank > bestRank) {
        bestActive = { message, text, coversAllContent, contentHits };
      }
    }

    // A later boundary in the unread rest could still discard a side chat's match.
    if (side && (bestActive || bestSelfContained) && (capped || abortedOrTimedOut || isExpired())) {
      bestActive = undefined;
      bestSelfContained = undefined;
      response.truncated = true;
    }

    if (capped) response.truncated = true;
    // If the file hit the MAX_FILE_BYTES cap, trailing branch switches are unread: do not
    // combine terms across messages or emit an unverified branch entryId.
    let found = false;
    if (!capped && ownText && activeOwnHit && activePending.length === 0 && bestActive) {
      const snippet = buildMessageSnippet(session, bestActive.message, bestActive.text, matchers, true);
      if (snippet) {
        const tier = fullTitleMatch ? 3 : bestActive.coversAllContent ? 2 : 1;
        hitsByIndex.set(index, { tier, index, result: snippet });
        found = true;
      }
    } else if (ownText && bestSelfContained && (capped || !fullTitleMatch)) {
      const snippet = buildMessageSnippet(session, bestSelfContained.message, bestSelfContained.text, matchers, false);
      if (snippet) {
        const tier = fullTitleMatch ? 3 : contentMatchers.every((m) => m.test(bestSelfContained.text)) ? 2 : 1;
        hitsByIndex.set(index, { tier, index, result: snippet });
        found = true;
      }
    }

    if (!found && side && ownText && fullTitleMatch && !abortedOrTimedOut && !isExpired()) {
      const hit = buildTitleHit(session, displayTitle, matchers);
      if (hit) hitsByIndex.set(index, { tier: 3, index, result: hit });
    }

    const finalTier = hitsByIndex.get(index)?.tier ?? 0;
    if (finalTier >= 3) earlierTier3++;
    if (finalTier >= 2) earlierTier2Plus++;
  }

  // Caller cancellation discards partial hits; internal budget timeout keeps collected ones.
  if (requestSignal?.aborted) {
    return { results: [], truncated: true };
  }

  const scored = [...hitsByIndex.values()].sort((a, b) => b.tier - a.tier || a.index - b.index);
  if (scored.length > MAX_RESULTS) {
    response.truncated = true;
    scored.length = MAX_RESULTS;
  }
  response.results = scored.map((item) => item.result);
  return response;
}
