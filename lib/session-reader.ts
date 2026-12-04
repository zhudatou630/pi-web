import {
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, createReadStream, type Dirent, fstatSync, openSync, readSync, statSync } from "fs";
import { readdir, stat } from "fs/promises";
import { createInterface } from "node:readline";
import { dirname, isAbsolute, join, normalize as normalizePath, relative, resolve as resolvePath, sep } from "path";
import type { AgentMessage, ImageContent, SessionEntry, SessionHeader, SessionInfo, SessionContext, SessionOutlineItem } from "./types";
import type { AgentSessionWrapper } from "./rpc-manager";
import { normalizeToolCalls, projectMessageForBrowser } from "./normalize";
import { getMessageGroupBoundaries, getThinkingPreview, isMessageGroupBoundary, type MessageGroupMessage } from "./message-display";
import { projectIdentityKey } from "./project-identity";
import { sessionPathKey } from "./session-path";
import { skillExpansionToCommand } from "./slash-display";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";
import { resolveProject, type ProjectInfo } from "./worktree";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents";
import { timingCallsByAt, type TimingCall } from "./model-timing";
import { checkSessionMembership, listSessionsIncremental, type ScannedSessionInfo } from "./session-list-scanner";
import { isRoutineRunEnd, routineRunTagOfEntry, type RoutineRunTag } from "./routine-run-entry";
import { CACHE_KEEPALIVE_USAGE_KIND, foldCacheWarm } from "./cache-keepalive";

export { getAgentDir };

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SESSION_RELATION_MAX_BYTES = 256 * 1024;
const SESSION_RELATION_MAX_LINES = 2;
/** A subagent session writes its model and thinking level right after the meta entry. */
const SUBAGENT_SETTINGS_HEAD_LINES = 8;
const SESSION_RESULT_MAX_BYTES = 256 * 1024;
/** Bounded tail read used to detect writes made by another process. */
const SESSION_TAIL_PROBE_BYTES = 64 * 1024;

function readBoundedLinesFromFd(
  fd: number,
  maxBytes: number,
  maxLines: number,
  startPosition = 0,
): { lines: string[]; nextPosition: number; reachedEof: boolean } {
  const chunks: Buffer[] = [];
  let position = startPosition;
  let newlineCount = 0;
  let reachedEof = false;

  while (position < maxBytes && newlineCount < maxLines) {
    const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes - position));
    const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
    if (bytesRead === 0) {
      reachedEof = true;
      break;
    }
    const data = buffer.subarray(0, bytesRead);
    let end = data.length;
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== 0x0a) continue;
      newlineCount += 1;
      if (newlineCount === maxLines) {
        end = index + 1;
        break;
      }
    }
    position += end;
    chunks.push(data.subarray(0, end));
  }

  const source = Buffer.concat(chunks).toString("utf8");
  const lines = source.split("\n");
  if (!reachedEof && !source.endsWith("\n")) lines.pop();
  if (lines.at(-1) === "") lines.pop();
  return {
    lines: lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line),
    nextPosition: position,
    reachedEof,
  };
}

function readBoundedLines(filePath: string, maxBytes: number, maxLines: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    return readBoundedLinesFromFd(fd, maxBytes, maxLines).lines;
  } finally {
    closeSync(fd);
  }
}

function readBoundedTailLinesFromFd(fd: number, maxBytes: number): string[] {
  const fileSize = fstatSync(fd).size;
  const start = Math.max(0, fileSize - maxBytes);
  const buffer = Buffer.allocUnsafe(fileSize - start);
  const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
  if (bytesRead === 0) return [];

  const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
  if (start > 0) {
    const previousByte = Buffer.allocUnsafe(1);
    readSync(fd, previousByte, 0, 1, start - 1);
    if (previousByte[0] !== 0x0a) lines.shift();
  }
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
}

function parseSessionEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try {
      const entry = JSON.parse(line) as SessionEntry;
      return [entry];
    } catch {
      return [];
    }
  });
}

function readSessionRelationEntries(filePath: string): SessionEntry[] {
  const fd = openSync(filePath, "r");
  try {
    // Single open: read only the 2-line prefix first so ordinary forks never overread;
    // continue from the exact byte offset on the same fd only for subagents.
    const prefix = readBoundedLinesFromFd(fd, SESSION_RELATION_MAX_BYTES, SESSION_RELATION_MAX_LINES);
    const prefixEntries = parseSessionEntries(prefix.lines.slice(1));
    const isSubagent = prefixEntries.some((entry) => (
      entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE
    ));
    if (!isSubagent) return prefixEntries;

    const remainingLines = Math.max(0, SUBAGENT_SETTINGS_HEAD_LINES - prefix.lines.length);
    const moreHead = !prefix.reachedEof && remainingLines > 0 && prefix.nextPosition < SESSION_RELATION_MAX_BYTES
      ? readBoundedLinesFromFd(fd, SESSION_RELATION_MAX_BYTES, remainingLines, prefix.nextPosition).lines
      : [];

    // Bounded head + tail, never the whole file: a cold list build reaches every
    // subagent row (hundreds of files, some tens of MB).
    return [
      ...prefixEntries,
      ...parseSessionEntries(moreHead),
      ...parseSessionEntries(readBoundedTailLinesFromFd(fd, SESSION_RESULT_MAX_BYTES)),
    ];
  } finally {
    closeSync(fd);
  }
}

export async function attachSessionProjectInfo(sessions: SessionInfo[]): Promise<SessionInfo[]> {
  const uniqueCwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  await Promise.all(uniqueCwds.map(async (cwd) => {
    projectByCwd.set(cwd, await resolveProject(cwd));
  }));

  return sessions.map((session) => {
    const project = session.cwd ? projectByCwd.get(session.cwd) : undefined;
    const projectRoot = project?.projectRoot ?? session.cwd;
    return {
      ...session,
      projectRoot,
      projectKey: projectIdentityKey(projectRoot),
      ...(project?.branch ? { branch: project.branch } : {}),
      ...(project?.isWorktree ? { isWorktree: true } : {}),
    };
  });
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
): SessionInfo[] {
  const byId = new Map(supplementalSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  // Live subagent status/settings are the exception: the wrapper owns current
  // selections and queued/running state; stale disk runs become interrupted.
  for (const session of persistedSessions) {
    const live = byId.get(session.id);
    const relation = session.relation?.kind === "subagent" && live?.relation?.kind === "subagent"
      ? { ...session.relation, status: live.relation.status, ...(live.relation.model ? { model: live.relation.model } : {}), ...(live.relation.thinkingLevel !== undefined ? { thinkingLevel: live.relation.thinkingLevel } : {}) }
      : session.relation;
    byId.set(session.id, relation === session.relation ? session : { ...session, relation });
  }
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

type ScannedRelation = {
  subagent: ReturnType<typeof readSubagentRun>;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
};

/**
 * A fork's or subagent's relation, per scanned row. The scanner hands back the
 * same row object while the file's size and mtime hold and a new one once they
 * change, so the row is the cache key: otherwise every list rebuild re-reads
 * every child file synchronously, though only the session that just ran changed.
 * A failed read is not cached.
 */
const scannedRelations = new WeakMap<ScannedSessionInfo, ScannedRelation>();

function readScannedRelation(s: ScannedSessionInfo): ScannedRelation {
  const cached = scannedRelations.get(s);
  if (cached) return cached;
  try {
    const entries = readSessionRelationEntries(s.path);
    const subagent = readSubagentRun(entries, s.id, s.path);
    // The sample is not a connected branch, so read it in file order; subagent
    // sessions rarely branch, and the live wrapper overrides while one runs.
    let model: ScannedRelation["model"];
    let thinkingLevel: string | undefined;
    if (subagent) {
      for (const entry of entries) {
        if (entry.type === "model_change") model = { provider: entry.provider, id: entry.modelId };
        if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
        if (entry.type === "message" && entry.message.role === "assistant") {
          const { provider, model: id } = entry.message as { provider?: unknown; model?: unknown };
          if (typeof provider === "string" && typeof id === "string") model = { provider, id };
        }
      }
    }
    const relation = {
      subagent,
      ...(model ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    };
    scannedRelations.set(s, relation);
    return relation;
  } catch {
    // Malformed or concurrently removed session: read it again next time.
    return { subagent: null };
  }
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  const scanned = await listSessionsIncremental();
  const pathToId = new Map<string, string>();
  for (const s of scanned) pathToId.set(sessionPathKey(s.path), s.id);

  const sessions = scanned.map((s) => {
    cacheSessionPath(s.id, s.path);
    const originSessionId = s.parentSessionPath ? pathToId.get(sessionPathKey(s.parentSessionPath)) : undefined;
    const { subagent, model, thinkingLevel } = s.parentSessionPath && !s.sideParentSessionId
      ? readScannedRelation(s)
      : { subagent: null };
    return {
      path: s.path,
      id: s.id,
      cwd: s.cwd,
      name: s.name,
      created: s.created.toISOString(),
      modified: s.modified.toISOString(),
      messageCount: s.messageCount,
      firstMessage: s.firstMessage || "(no messages)",
      parentSessionId: originSessionId,
      ...(s.routineId ? { routineId: s.routineId } : {}),
      ...(s.routineRunOnly ? { routineRunOnly: true } : {}),
      ...(s.lastError ? { lastError: s.lastError } : {}),
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagent.status, ...(model ? { model } : {}), thinkingLevel } }
        : s.sideParentSessionId
          ? { relation: { kind: "side" as const, parentSessionId: s.sideParentSessionId } }
          : s.parentSessionPath
            ? { relation: { kind: "fork" as const, ...(originSessionId ? { originSessionId } : {}) } }
            : {}),
      transient: false,
    };
  });
  return attachSessionProjectInfo(sessions);
}

export async function listAllSessions(options: { force?: boolean } = {}): Promise<SessionInfo[]> {
  if (options.force) invalidateSessionListCache();
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  if (globalThis.__piSessionListCache && Date.now() - globalThis.__piSessionListCache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return globalThis.__piSessionListCache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // If a mutation invalidated this scan, make this caller join (or start) a
    // scan for the current generation. Returning the stale result here made a
    // refresh race indistinguishable from a successful refresh.
    if ((globalThis.__piSessionListGeneration ?? 0) !== generation) {
      return listAllSessions();
    }
    globalThis.__piSessionListCache = { data, ts: Date.now() };
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number } | undefined;
  var __piSessionReadCache: Map<string, { fingerprint: string; bytes: number; manager: SessionManager }> | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function defaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function resolvePathWithinDefaultSessions(
  filePath: string,
  sessionsDir = resolvePath(defaultSessionsDir()),
): string | null {
  const candidatePath = resolvePath(filePath);
  const relativePath = relative(sessionsDir, candidatePath);
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
    ? candidatePath
    : null;
}

async function findSessionPathById(sessionId: string): Promise<string | null> {
  // The filename is only a candidate hint; the bounded header check remains
  // authoritative so future layouts and malformed files use the full fallback.
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  let projectDirs: Dirent[];
  const sessionsDir = resolvePath(defaultSessionsDir());
  try {
    projectDirs = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const suffix = `_${sessionId}.jsonl`;
  let match: string | undefined;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory() && !projectDir.isSymbolicLink()) continue;
    const projectPath = resolvePathWithinDefaultSessions(
      join(sessionsDir, projectDir.name),
      sessionsDir,
    );
    if (!projectPath) continue;

    let files: string[];
    try {
      files = await readdir(projectPath);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      const candidate = resolvePathWithinDefaultSessions(
        join(projectPath, file),
        sessionsDir,
      );
      if (!candidate) continue;
      try {
        if (readSessionHeader(candidate)?.id !== sessionId) continue;
      } catch {
        continue;
      }
      // Do not choose between duplicate candidates; retain the existing
      // catalogue fallback for its current resolution semantics.
      if (match && match !== candidate) return null;
      match = candidate;
    }
  }

  return match ?? null;
}

function findSessionIdByPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const candidate = resolvePathWithinDefaultSessions(filePath);
  if (!candidate) return undefined;
  try {
    const sessionId = readSessionHeader(candidate)?.id;
    if (!sessionId) return undefined;
    cacheSessionPath(sessionId, candidate);
    return sessionId;
  } catch {
    return undefined;
  }
}

export function invalidateSessionListCache(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  globalThis.__piSessionListCache = undefined;
}

export function getSessionListVersion(): number {
  // Session files another process (the pi CLI) creates or deletes bump no
  // version. Every poll of the version may start a filename check instead.
  void checkSessionMembership(defaultSessionsDir(), invalidateSessionListCache);
  return globalThis.__piSessionListGeneration ?? 0;
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

/**
 * The newest entry id in a session file, read from a bounded tail.
 *
 * A live in-memory wrapper only reflects appends Pi Web itself made. When another
 * pi process (the TUI) writes the same file, the wrapper's entries silently
 * diverge from disk and the read endpoints keep serving that stale snapshot until
 * the wrapper is evicted by the idle timeout. Comparing the newest on-disk entry
 * against the wrapper's own entries detects exactly that.
 *
 * The header carries the session id rather than an entry id, so it is skipped.
 * `appendFileSync` is not atomic from a reader's perspective, so a torn trailing
 * line is tolerated: the scan walks back to the last complete line.
 *
 * `overlongLine` reports the one case the window cannot answer: a single entry
 * larger than `maxBytes` (a big image tool result, say) has no complete line inside
 * the window, so the newest entry is genuinely unknown. Callers must treat that as
 * "changed" rather than "unchanged" — silently returning null would leave a stale
 * wrapper in place, which is the bug this probe exists to fix.
 */
export interface LatestEntryProbe {
  entryId: string | null;
  overlongLine: boolean;
}

export function probeLatestEntryId(filePath: string, maxBytes = SESSION_TAIL_PROBE_BYTES): LatestEntryProbe {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return { entryId: null, overlongLine: false };
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return { entryId: null, overlongLine: false };
    const readSize = Math.min(size, Math.max(1, maxBytes));
    const start = size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    const bytesRead = readSync(fd, buffer, 0, readSize, start);
    if (bytesRead <= 0) return { entryId: null, overlongLine: false };

    // A partial first line (we sliced mid-file) is only dropped when we did not
    // start at the beginning, where it is genuine content.
    const raw = buffer.subarray(0, bytesRead);
    const slicedMidFile = start > 0;
    // `start > 0` alone does not mean the window's first line is partial: the byte
    // before the window may be a newline, in which case the window begins exactly
    // on a line boundary. Only a non-newline byte there proves we cut a line in
    // half — that is what distinguishes "the newest line is too long to read" from
    // "the window holds several complete entries".
    let firstLineIsPartial = false;
    if (slicedMidFile) {
      const previousByte = Buffer.allocUnsafe(1);
      readSync(fd, previousByte, 0, 1, start - 1);
      firstLineIsPartial = previousByte[0] !== 0x0a;
    }
    const lines = raw.toString("utf8").split("\n");
    if (firstLineIsPartial) lines.shift();

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Torn trailing line from a concurrent append.
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const entry = parsed as { type?: unknown; id?: unknown };
      if (entry.type === "session") continue;
      if (typeof entry.id === "string" && entry.id.length > 0) return { entryId: entry.id, overlongLine: false };
    }

    // Nothing parseable found. If the window's own first line was cut in half, the
    // newest entry is longer than the window and the caller must rebuild rather
    // than trust a stale wrapper.
    return { entryId: null, overlongLine: firstLineIsPartial };
  } catch {
    return { entryId: null, overlongLine: false };
  } finally {
    closeSync(fd);
  }
}

/** Convenience wrapper for callers that only need the id. */
export function readLatestEntryIdFromFile(
  filePath: string,
  maxBytes = SESSION_TAIL_PROBE_BYTES,
): string | null {
  return probeLatestEntryId(filePath, maxBytes).entryId;
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  if (cached) return cached;

  const targetedPath = await findSessionPathById(sessionId);
  if (targetedPath) {
    cacheSessionPath(sessionId, targetedPath);
    return getPathCache().get(sessionId) ?? null;
  }

  // Unknown layouts, malformed candidates, and duplicate IDs retain the
  // existing authoritative catalogue scan instead of negative-caching a miss.
  await listAllSessions();
  return getPathCache().get(sessionId) ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  const targetedId = findSessionIdByPath(filePath);
  if (targetedId) return targetedId;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const firstLine = readBoundedLines(filePath, SESSION_HEADER_MAX_BYTES, 1)[0]?.trimEnd();
  if (!firstLine) return null;
  try {
    const header = JSON.parse(firstLine) as SessionHeader;
    return header.type === "session" ? header : null;
  } catch {
    return null;
  }
}

/** Parsed session files kept for read-only routes, bounded by on-disk bytes. */
const SESSION_READ_CACHE_MAX_BYTES = 64 * 1024 * 1024;

function sessionFileFingerprint(filePath: string): { key: string; size: number } | null {
  try {
    const stat = statSync(filePath);
    return { key: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * A parsed session for READ-ONLY use (detail, context, outline, entry lookups).
 * Opening a large session parses the whole JSONL synchronously (~100 ms for 40 MB),
 * and one page open fetches detail, outline and every deferred image separately.
 * The parse is reused while the file's size/mtime/ctime/inode hold; it is cached only
 * when the file did not change during the parse (an append or an SDK migration
 * rewrite in between is re-read next time). Never append through the result.
 */
export function openSessionForRead(filePath: string): SessionManager {
  const cache = globalThis.__piSessionReadCache ??= new Map();
  const before = sessionFileFingerprint(filePath);
  const hit = cache.get(filePath);
  if (hit && before && hit.fingerprint === before.key) {
    cache.delete(filePath);
    cache.set(filePath, hit);
    return hit.manager;
  }
  cache.delete(filePath);
  const manager = SessionManager.open(filePath, dirname(filePath));
  const after = sessionFileFingerprint(filePath);
  if (before && after && before.key === after.key && after.size <= SESSION_READ_CACHE_MAX_BYTES) {
    cache.set(filePath, { fingerprint: after.key, bytes: after.size, manager });
    let total = 0;
    for (const entry of cache.values()) total += entry.bytes;
    for (const [key, entry] of cache) {
      if (total <= SESSION_READ_CACHE_MAX_BYTES) break;
      cache.delete(key);
      total -= entry.bytes;
    }
  }
  return manager;
}

/** Remove before handing a mutable manager to RPC, even if its fingerprint is stale. */
export function takeCachedSessionForRpc(filePath: string): SessionManager | undefined {
  const cache = globalThis.__piSessionReadCache;
  const hit = cache?.get(filePath);
  if (!cache || !hit) return undefined;
  cache.delete(filePath);
  return sessionFileFingerprint(filePath)?.key === hit.fingerprint ? hit.manager : undefined;
}

/** null means no such session; undefined means the session lacks this entry. */
export async function readSessionEntryById(
  sessionId: string, entryId: string, live?: AgentSessionWrapper,
  cacheLimit = SESSION_READ_CACHE_MAX_BYTES,
): Promise<SessionEntry | undefined | null> {
  const current = live?.isAlive() ? live.inner.sessionManager.getEntry(entryId) : undefined;
  if (current) return current as unknown as SessionEntry;

  const filePath = await resolveSessionPath(sessionId);
  if (!filePath) return null;
  let size: number;
  try { size = (await stat(filePath)).size; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (size > cacheLimit) {
    const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: 1024 * 1024 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const literal = JSON.stringify(entryId);
    let legacy = false;
    let first = true;
    try {
      for await (const line of lines) {
        if (!first && !line.includes(literal)) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (first) {
          first = false;
          if (record?.type === "session" && (record.version ?? 1) < 2) {
            legacy = true; // v1 needs the SDK to assign entry ids.
            break;
          }
        }
        if (record?.id === entryId && record.type !== "session") return record;
      }
      if (!legacy) return undefined;
    } finally {
      lines.close();
      stream.destroy();
    }
  }
  return openSessionForRead(filePath).getEntry(entryId) as unknown as SessionEntry | undefined;
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = openSessionForRead(filePath).getEntries();
  return entries as unknown as SessionEntry[];
}

export function getLatestModelChange(entries: SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "model_change") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return null;
}

function getSessionSettingsFromBranch(branch: SessionEntry[]): Pick<SessionContext, "thinkingLevel" | "model"> {
  let thinkingLevel: string | undefined;
  let responseModel: SessionContext["model"] | undefined;

  for (let i = branch.length - 1; i >= 0 && (thinkingLevel === undefined || responseModel === undefined); i--) {
    const entry = branch[i];
    if (thinkingLevel === undefined && entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel;
    }
    if (responseModel === undefined && entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message as { provider?: unknown; model?: unknown };
      if (typeof message.provider === "string" && typeof message.model === "string") {
        responseModel = { provider: message.provider, modelId: message.model };
      }
    }
  }

  return {
    thinkingLevel: thinkingLevel ?? "off",
    model: getLatestModelChange(branch) ?? responseModel ?? null,
  };
}

function resolveBranchEntries(
  entries: SessionEntry[],
  leafId: string | null,
): { byId: Map<string, SessionEntry>; chain: SessionEntry[] } {
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);
  const leaf = leafId ? byId.get(leafId) : entries[entries.length - 1];
  if (!leaf) return { byId, chain: [] };
  const chain: SessionEntry[] = [];
  let current: SessionEntry | undefined = leaf;
  while (current) {
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  chain.reverse();
  return { byId, chain };
}

function sliceBranchTail(chain: SessionEntry[], tail: number): SessionEntry[] {
  if (tail <= 0 || tail >= chain.length) return chain;
  const shapes = chain.map(sessionGroupMessage);
  const boundaries = getMessageGroupBoundaries(shapes);
  const minStart = Math.max(0, chain.length - Math.max(tail, SESSION_TAIL_ANCHOR_LIMIT));
  let start = Math.max(0, chain.length - tail);
  while (start > minStart && !boundaries.has(start)) start--;
  if (boundaries.has(start) && !isMessageGroupBoundary(shapes[start])) {
    // A custom at the page start cannot infer its boundary without the preceding reply.
    while (start > minStart && shapes[start].role !== "assistant") start--;
  }
  return chain.slice(start);
}

export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  tail?: number;
  excludeLeaf?: boolean;
  /** Session id used to build lazy URLs for historical tool-result images. */
  sessionId?: string;
  /** A routine's current name (renamed since the run, or a marker older than names); else the run's. */
  routineName?: (routineId: string) => string | undefined;
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf } = options;
  // History pages retain the original branch order, including compacted messages.
  // SDK context filtering can drop a page's messages when firstKeptEntryId is outside it.
  const resolved = leafId === null ? null : resolveBranchEntries(entries, leafId ?? null);
  const fullChain = resolved?.chain ?? [];
  const pageChain = excludeLeaf ? fullChain.slice(0, -1) : fullChain;
  const sliced = leafId === null
    ? []
    : sliceBranchTail(pageChain, tail && tail > 0 ? tail : pageChain.length);
  const hasMore = Boolean(tail && tail > 0 && sliced[0]?.parentId);

  // Convert messages and their IDs together to keep fork/navigation targets aligned.
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  // Whole file: a page's last reply may have its timing entry in the newer page.
  const timingByAt = timingCallsByAt(entries);
  // A routine run appends its marker right before its prompt: label that user message. Any other
  // message first means the run sent none (e.g. a command). A page can start at the prompt itself.
  let routineRun = hasMore && resolved ? routineRunBefore(resolved.byId, sliced[0]!, options, timingByAt) : undefined;
  for (const entry of sliced) {
    if (entry.type === "usage" && entry.kind === CACHE_KEEPALIVE_USAGE_KIND) {
      const { message, merged } = foldCacheWarm(messages.at(-1), entry);
      if (merged) {
        messages[messages.length - 1] = message;
        entryIds[entryIds.length - 1] = entry.id;
      } else {
        messages.push(message);
        entryIds.push(entry.id);
      }
      continue;
    }
    routineRun = isRoutineRunEnd(entry) ? undefined : routineRunTagOfEntry(entry) ?? routineRun;
    let m = entryToUiMessage(entry, options, timingByAt);
    if (m?.role === "user") {
      // A copy: the message may be the live session's own object.
      if (routineRun) {
        const name = options.routineName?.(routineRun.routineId) ?? routineRun.name;
        m = { ...m, routineRun: name ? { ...routineRun, name } : routineRun };
      }
      routineRun = undefined;
    } else if (m) {
      routineRun = undefined;
    }
    if (m) {
      messages.push(m);
      entryIds.push(entry.id);
    }
  }

  return {
    messages,
    entryIds,
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    ...(leafId === null ? { thinkingLevel: "off", model: null } : getSessionSettingsFromBranch(fullChain)),
  };
}

/** Grouping fields only: pagination must not normalize or copy message bodies. */
function sessionGroupMessage(entry: SessionEntry): MessageGroupMessage {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" ? {} : entry.message;
    case "compaction":
      return { role: "custom", customType: "compaction", display: true };
    case "branch_summary":
      return entry.summary ? { role: "user" } : {};
    case "custom_message":
      return { role: "custom", customType: entry.customType, display: entry.display, details: entry.details };
    default:
      return {};
  }
}

const OUTLINE_PREVIEW_LIMIT = 120;

function cleanPromptPreviewText(text: string): string {
  const cmd = skillExpansionToCommand(text);
  if (cmd) return cmd;
  const names = [...text.matchAll(/<skill\s+name="([^"\n]+)"[^>]*>/gi)].map((m) => `/skill:${m[1]}`);
  const res = names.length
    ? `${names.join(" ")} ${text.replace(/<skill[^>]*>[\s\S]*?<\/skill>/gi, "").replace(/<skill[^>]*>[^\n]*/gi, "").trim()}`.trimEnd()
    : text;
  return res.replace(/^(?:About this passage:\s*(?:>\s*)?|>\s*|[“"「『])/, "");
}

export function userMessagePreview(content: unknown, limit = OUTLINE_PREVIEW_LIMIT): string {
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((block): block is { type: string; text?: string } => Boolean(block) && typeof block === "object" && (block as { type?: string }).type === "text")
      .map((block) => block.text ?? "")
      .join("\n");
  }
  const cleaned = cleanPromptPreviewText(text);
  const flattened = cleaned.replace(/\s+/g, " ").trim();
  if (flattened.length <= limit) return flattened;
  return `${flattened.slice(0, limit).trimEnd()}…`;
}

/** Active-branch user prompts only: cheap minimap directory, no tool bodies. */
export function buildSessionOutline(
  entries: SessionEntry[],
  leafId?: string | null,
): SessionOutlineItem[] {
  if (leafId === null) return [];
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  let current: SessionEntry | undefined = leafId ? byId.get(leafId) : entries[entries.length - 1];
  const items: SessionOutlineItem[] = [];
  while (current) {
    if (current.type === "message" && current.message.role === "user") {
      items.push({ entryId: current.id, preview: userMessagePreview(current.message.content) || "…" });
    }
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  items.reverse();
  return items;
}

/** Hard cap when extending a tail page back to the nearest turn anchor. */
const SESSION_TAIL_ANCHOR_LIMIT = 1000;

/** The routine marker still waiting for a user message when a page starts at `first`. */
function routineRunBefore(
  byId: ReadonlyMap<string, SessionEntry>,
  first: SessionEntry,
  options: BuildSessionContextOptions,
  timingByAt: ReadonlyMap<number, TimingCall>,
): RoutineRunTag | undefined {
  for (let entry = first.parentId ? byId.get(first.parentId) : undefined; entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
    const tag = routineRunTagOfEntry(entry);
    if (tag) return tag;
    if (isRoutineRunEnd(entry) || entryToUiMessage(entry, options, timingByAt)) return undefined;
  }
  return undefined;
}

/**
 * Walk the active branch iteratively (deep histories overflow recursion), inspecting
 * grouping fields only. Extend the tail to a shared boundary, within the existing
 * cap; inferred boundaries also retain the preceding assistant as client evidence.
 * Message body conversion and transfer remain bounded by the page size.
 */
export function sliceActiveBranch(
  entries: SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
): SessionEntry[] {
  if (tail <= 0) return entries;
  const { chain } = resolveBranchEntries(entries, leafId);
  // Pagination: `before` is the oldest entry already loaded, so the next page
  // must start at its parent to avoid duplicating `before` when prepended.
  const activeChain = excludeLeaf ? chain.slice(0, -1) : chain;
  if (activeChain.length === 0) return [];
  return sliceBranchTail(activeChain, tail);
}
function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function deferHistoryBase64Images(
  message: AgentMessage,
  sessionId: string | undefined,
  entryId: string,
): AgentMessage {
  if (message.role !== "toolResult" && message.role !== "user") return message;
  if (!Array.isArray(message.content)) return message;
  const isUser = message.role === "user";

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.flatMap((block, blockIndex) => {
    const image = base64ImageInfo(block);
    if (!image) return [block];

    // Keep the initial history response small, but preserve an image block that
    // the browser can load only when its collapsed tool result is expanded.
    if (
      sessionId &&
      image.mime &&
      TOOL_RESULT_IMAGE_MIMES.has(image.mime) &&
      image.bytes > 0 &&
      image.bytes <= MAX_TOOL_RESULT_IMAGE_BYTES
    ) {
      const source: ImageContent["source"] = {
        type: "url",
        media_type: image.mime,
        url: `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/tool-result-image?blockIndex=${blockIndex}`,
      };
      return [{ type: "image", source } satisfies ImageContent];
    }

    // User images are part of what the user sent: never drop them, keep them inline.
    if (isUser) return [block];
    // Retain the old bounded fallback for callers that do not have a session id.
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return [];
  });
  if (omitted === 0) return { ...message, content };

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
  timingByAt: ReadonlyMap<number, TimingCall>,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // Non-assistant messages — including bashExecution — return unchanged after normalizeToolCalls.
  switch (entry.type) {
    case "message": {
      // Transcript system messages carry the prompt and tool loadout (Pi >= 0.86).
      // They are provider input, not conversation, so they never render.
      if (entry.message.role === "system") return null;
      const displayMessage = projectMessageForBrowser(entry.message);
      let message = options.deferToolResultImages
        ? deferHistoryBase64Images(normalizeToolCalls(displayMessage), options.sessionId, entry.id)
        : normalizeToolCalls(displayMessage);
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (message.role === "system") return null;
      if (message.role !== "assistant") return message;
      const completedAt = parseEntryTimestamp(entry.timestamp);
      if (completedAt !== undefined) {
        message = { ...message, completedAt };
      }
      const modelTiming = typeof message.timestamp === "number" ? timingByAt.get(message.timestamp) : undefined;
      if (modelTiming) message = { ...message, modelTiming };
      if (!options.deferThinking) return message;
      return {
        ...message,
        content: message.content.map((block, sourceIndex) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: getThinkingPreview(block.thinking), deferred: true, sourceIndex }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
