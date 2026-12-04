import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { isIgnoredEntryName } from "@/lib/file-ignore";
import { readOnlyGitEnvironment } from "@/lib/git-environment";
import {
  AT_RESULT_LIMIT,
  buildEntriesFromFiles,
  filterFileEntries,
  type FileIndexEntry,
} from "@/lib/file-fuzzy";

const execFileAsync = promisify(execFile);

/** Cap on the plain (no-query) response used as the client-side index */
const MAX_FILES = 5000;
/** Hard caps on the full in-memory listing that ?q= searches against */
const GIT_HARD_CAP = 200_000;
const WALK_HARD_CAP = 50_000;
const MAX_WALK_DEPTH = 12;
const WALK_BATCH_SIZE = 32;
const WALK_TIME_BUDGET_MS = 1000;
const MAX_QUERY_LENGTH = 500;
const MAX_RESULT_LIMIT = 500;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;

interface FileListing {
  /** Full file listing up to the hard cap (non-ignored files first in git repos) */
  files: string[];
  /** Directories discovered during walk (includes empty directories and linked dirs) */
  dirs: string[];
  /** Paths hidden by .gitignore (still visible in the file explorer) */
  ignored?: Set<string>;
  /** True when any file/time cap truncated the listing */
  hardTruncated: boolean;
  /** True when the plain `files.slice(0, MAX_FILES)` response omits dirs or ignored flags */
  clientIncomplete: boolean;
}

interface CacheEntry {
  listing: FileListing;
  /** Derived lazily on the first ?q= search against this listing */
  entries?: readonly FileIndexEntry[];
  fileEntries?: readonly FileIndexEntry[];
  version?: string;
  expiresAt: number;
}

interface CwdBuildState {
  active: number;
  nextSeq: number;
  publishedSeq: number;
}

// Per-cwd cache on globalThis so it survives Next.js hot-reload; the @ menu
// re-requests on every open and searches on every keystroke, so listings must
// not be recomputed within a short window.
declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
  var __piFileIndexPending: Map<string, Promise<CacheEntry>> | undefined;
  var __piFileIndexBuilds: Map<string, CwdBuildState> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

function getPendingIndexBuilds(): Map<string, Promise<CacheEntry>> {
  if (!globalThis.__piFileIndexPending) globalThis.__piFileIndexPending = new Map();
  return globalThis.__piFileIndexPending;
}

function getCwdBuilds(): Map<string, CwdBuildState> {
  if (!globalThis.__piFileIndexBuilds) globalThis.__piFileIndexBuilds = new Map();
  return globalThis.__piFileIndexBuilds;
}

function addAncestorDirs(filePath: string, into: Set<string>): void {
  let idx = filePath.indexOf("/");
  while (idx !== -1) {
    into.add(filePath.slice(0, idx));
    idx = filePath.indexOf("/", idx + 1);
  }
}

async function listWithGit(cwd: string): Promise<{ files: string[]; hardTruncated: boolean } | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.fsmonitor=false", "-C", cwd, "ls-files", "--cached", "--others", "--deduplicate", "--exclude-standard", "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: readOnlyGitEnvironment() },
    );
    const all = stdout.split("\0").filter(Boolean);
    if (all.length > GIT_HARD_CAP) {
      return { files: all.slice(0, GIT_HARD_CAP), hardTruncated: true };
    }
    return { files: all, hardTruncated: false };
  } catch {
    return null;
  }
}

async function listWithWalk(cwd: string, rootStat: fs.Stats, allowedRoots: Set<string>): Promise<{ files: string[]; dirs: string[]; hardTruncated: boolean }> {
  const files: string[] = [];
  const dirs: string[] = [];
  const visitedDirs = new Set<string>([`${rootStat.dev}:${rootStat.ino}`]);
  const deadline = Date.now() + WALK_TIME_BUDGET_MS;
  // BFS so shallow files win when a cap truncates the listing.
  const frontier: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];
  let head = 0;

  while (head < frontier.length) {
    if (Date.now() >= deadline) return { files, dirs, hardTruncated: true };
    const batchEnd = Math.min(frontier.length, head + WALK_BATCH_SIZE);
    const batch = frontier.slice(head, batchEnd);
    head = batchEnd;
    const listings = await Promise.all(
      batch.map((item) => fs.promises.readdir(item.abs, { withFileTypes: true }).catch(() => null)),
    );
    for (let i = 0; i < batch.length; i++) {
      const dirents = listings[i];
      if (!dirents) continue;
      const { abs, rel, depth } = batch[i];
      for (const d of dirents) {
        if (isIgnoredEntryName(d.name)) continue;
        const childAbs = path.join(abs, d.name);
        const isSymlink = d.isSymbolicLink();
        let isDir: boolean | null;
        let linkStat: fs.Stats | null = null;
        if (isSymlink) {
          if (!isExistingFilePathAllowed(childAbs, allowedRoots)) continue;
          try {
            linkStat = await fs.promises.stat(childAbs);
            isDir = linkStat.isDirectory();
          } catch {
            continue;
          }
        } else {
          isDir = resolveDirentIsDirectory(d, childAbs);
          if (isDir === null) continue;
        }
        const childRel = rel ? `${rel}/${d.name}` : d.name;
        if (isDir) {
          let shouldDescend = depth + 1 <= MAX_WALK_DEPTH;
          if (linkStat) {
            const key = `${linkStat.dev}:${linkStat.ino}`;
            if (visitedDirs.has(key)) shouldDescend = false;
            else visitedDirs.add(key);
          }
          dirs.push(childRel);
          if (shouldDescend) {
            frontier.push({ abs: childAbs, rel: childRel, depth: depth + 1 });
          }
        } else {
          if (files.length >= WALK_HARD_CAP) {
            return { files, dirs, hardTruncated: true };
          }
          files.push(childRel);
        }
      }
    }
  }
  return { files, dirs, hardTruncated: false };
}

function hasStandaloneDirs(clientFiles: readonly string[], walkDirs: readonly string[]): boolean {
  if (walkDirs.length === 0) return false;
  const derived = new Set<string>();
  for (const f of clientFiles) addAncestorDirs(f, derived);
  return walkDirs.some((d) => !derived.has(d));
}

async function buildFileListing(cwd: string, rootStat: fs.Stats, allowedRoots: Set<string>): Promise<FileListing> {
  const [gitListing, walkListing] = await Promise.all([
    listWithGit(cwd),
    listWithWalk(cwd, rootStat, allowedRoots),
  ]);
  if (!gitListing) {
    const clientFiles = walkListing.files.slice(0, MAX_FILES);
    return {
      ...walkListing,
      clientIncomplete: walkListing.files.length > MAX_FILES || hasStandaloneDirs(clientFiles, walkListing.dirs),
    };
  }

  // Directory symlinks appear in git ls-files as files; keep the walked directory kind authoritative.
  const walkDirSet = new Set(walkListing.dirs);
  const unignoredFiles = new Set<string>();
  const unignoredDirs = new Set<string>();
  const files: string[] = [];
  for (const f of gitListing.files) {
    if (walkDirSet.has(f)) {
      unignoredDirs.add(f);
      addAncestorDirs(f, unignoredDirs);
      continue;
    }
    unignoredFiles.add(f);
    addAncestorDirs(f, unignoredDirs);
    files.push(f);
  }

  const ignored = new Set<string>();
  let capped = gitListing.hardTruncated || walkListing.hardTruncated;
  for (const f of walkListing.files) {
    if (unignoredFiles.has(f) || walkDirSet.has(f)) continue;
    if (files.length >= GIT_HARD_CAP) {
      capped = true;
      break;
    }
    files.push(f);
    ignored.add(f);
  }
  for (const d of walkListing.dirs) {
    if (!unignoredDirs.has(d)) ignored.add(d);
  }

  const clientFiles = files.slice(0, MAX_FILES);
  const clientIncomplete = files.length > MAX_FILES
    || ignored.size > 0
    || hasStandaloneDirs(clientFiles, walkListing.dirs);

  return {
    files,
    dirs: walkListing.dirs,
    ...(ignored.size > 0 ? { ignored } : {}),
    hardTruncated: capped,
    clientIncomplete,
  };
}

function parseLimit(raw: string | null): number {
  if (!raw) return AT_RESULT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return AT_RESULT_LIMIT;
  return Math.min(MAX_RESULT_LIMIT, Math.trunc(parsed));
}

// GET /api/file-index?cwd=/abs/path[&q=query][&kind=file][&limit=N]
// Without q: { files: string[] (relative to cwd, capped at MAX_FILES),
// clientTruncated: boolean, serverHardTruncated: boolean }.
// With q: { matches: { path, isDir }[] } — ranked against the full listing
// (git-tracked/unignored files plus visible gitignored files such as data/).
// Guarded by the same allow-list as /api/files.
export async function GET(req: NextRequest) {
  try {
    const cwd = req.nextUrl.searchParams.get("cwd") ?? "";
    if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
      return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
    }
    const query = req.nextUrl.searchParams.get("q")?.slice(0, MAX_QUERY_LENGTH) ?? "";
    const kind = req.nextUrl.searchParams.get("kind");
    const limit = parseLimit(req.nextUrl.searchParams.get("limit"));
    const version = req.nextUrl.searchParams.get("version") ?? "";

    const allowedRoots = await getAllowedFileRoots();
    if (!isFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const cache = getIndexCache();
    const now = Date.now();
    let cached = cache.get(cwd);
    if (!cached || cached.expiresAt <= now || (version && cached.version !== version)) {
      const pending = getPendingIndexBuilds();
      const buildKey = `${cwd}\0${version}`;
      let build = pending.get(buildKey);
      if (!build) {
        const builds = getCwdBuilds();
        let buildState = builds.get(cwd);
        if (!buildState) {
          buildState = { active: 0, nextSeq: 0, publishedSeq: 0 };
          builds.set(cwd, buildState);
        }
        buildState.active += 1;
        const seq = ++buildState.nextSeq;
        build = buildFileListing(cwd, stat, allowedRoots).then((listing) => {
          const builtAt = Date.now();
          const entry: CacheEntry = { listing, version: version || undefined, expiresAt: builtAt + CACHE_TTL_MS };
          if (seq >= buildState.publishedSeq) {
            buildState.publishedSeq = seq;
            for (const [key, existing] of cache) {
              if (existing.expiresAt <= builtAt) cache.delete(key);
            }
            if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
            cache.set(cwd, entry);
          }
          return entry;
        }).finally(() => {
          if (pending.get(buildKey) === build) pending.delete(buildKey);
          buildState.active -= 1;
          if (buildState.active === 0 && builds.get(cwd) === buildState) {
            builds.delete(cwd);
          }
        });
        pending.set(buildKey, build);
      }
      cached = await build;
    }

    if (query) {
      const { listing } = cached;
      if (kind === "file") {
        cached.fileEntries ??= listing.files.map((filePath) => (
          listing.ignored?.has(filePath)
            ? { path: filePath, isDir: false, ignored: true }
            : { path: filePath, isDir: false }
        ));
        return NextResponse.json({ matches: filterFileEntries(cached.fileEntries, query, limit) });
      }
      cached.entries ??= buildEntriesFromFiles(listing.files, listing.dirs, listing.ignored);
      return NextResponse.json({ matches: filterFileEntries(cached.entries, query, limit) });
    }

    const { files, hardTruncated, clientIncomplete } = cached.listing;
    return NextResponse.json({
      files: files.slice(0, MAX_FILES),
      clientTruncated: clientIncomplete,
      serverHardTruncated: hardTruncated,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
