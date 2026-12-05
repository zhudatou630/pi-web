import { existsSync } from "fs";
import path from "path";
import { getAdditionalAllowedRoots, normalizeSlashes } from "./allowed-roots";
import { isExistingPathWithinRoots, isPathWithinRoots } from "./path-security";
import { samePath } from "./paths";
import { listAllSessions } from "./session-reader";
export { allowFileRoot, normalizeSlashes } from "./allowed-roots";
export { isWindowsAbsolutePath } from "./paths";

// Short-TTL cache for the allowed-roots set. Without this, every file list/read
// request re-scans every pi session on disk just to check access. 5s is short
// enough that newly-created cwds appear promptly; stored on globalThis so it
// survives Next.js hot-reload.
declare global {
  var __piAllowedRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
  var __piAllowedRootsPromise: Promise<Set<string>> | undefined;
}

const ALLOWED_ROOTS_TTL_MS = 5_000;

export async function getAllowedFileRoots(): Promise<Set<string>> {
  const now = Date.now();
  const cached = globalThis.__piAllowedRootsCache;
  if (cached && cached.expiresAt > now) return cached.roots;
  if (globalThis.__piAllowedRootsPromise) return globalThis.__piAllowedRootsPromise;

  const task = (async () => {
    const sessions = await listAllSessions();
    const roots = new Set<string>();
    for (const s of sessions) {
      if (s.cwd) roots.add(normalizeSlashes(s.cwd));
      // The project root (main repo shared by all worktrees) is browsable too —
      // the project dropdown lists it even when only worktrees have sessions.
      if (s.projectRoot) roots.add(normalizeSlashes(s.projectRoot));
    }

    for (const root of getAdditionalAllowedRoots()) roots.add(root);

    globalThis.__piAllowedRootsCache = { roots, expiresAt: Date.now() + ALLOWED_ROOTS_TTL_MS };
    return roots;
  })().finally(() => {
    if (globalThis.__piAllowedRootsPromise === task) globalThis.__piAllowedRootsPromise = undefined;
  });

  globalThis.__piAllowedRootsPromise = task;
  return task;
}

/** Authorize a path lexically, without touching the filesystem. */
export function isFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  return isPathWithinRoots(target, allowedRoots);
}

/** Authorize an existing path after resolving symbolic links. */
export function isExistingFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  return isExistingPathWithinRoots(target, allowedRoots);
}

/**
 * Authorize a non-existent path without following outward directory links.
 * Exact registered roots (e.g. a deleted session cwd or removed worktree) stay
 * allowed; any descendant must resolve its deepest existing ancestor inside
 * the allowed roots so a symlink pointing outside cannot probe external paths.
 */
export function isMissingFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  if (!isPathWithinRoots(target, allowedRoots)) return false;
  const normalized = normalizeSlashes(target);
  for (const root of allowedRoots) {
    if (samePath(normalized, root)) return true;
  }
  let ancestor = path.dirname(target);
  while (ancestor && !existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return false;
    ancestor = parent;
  }
  return Boolean(ancestor) && isExistingPathWithinRoots(ancestor, allowedRoots);
}
