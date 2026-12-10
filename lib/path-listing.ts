import { readdir } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { splitAtPath, type AtPathPrefix } from "./at-path";
import { resolveDirentIsDirectory } from "./file-dirent";
import { filterPathEntries, type FileIndexEntry, type PathListingResponse } from "./file-fuzzy";
import { isAlwaysHiddenEntry } from "./file-ignore";

/** Matches one answer lists; a broad directory narrows as more is typed. */
export const PATH_LISTING_LIMIT = 200;

export interface AtPath extends AtPathPrefix {
  /** The directory whose entries are listed. */
  directory: string;
}

/**
 * The directory a typed @ path lists, relative to the cwd or home. Null for a
 * token without a directory part. A Windows-looking prefix is absolute on
 * Windows only; elsewhere it names a child of the cwd, which is what it is.
 */
export function parseAtPath(cwd: string, raw: string): AtPath | null {
  const prefix = splitAtPath(raw);
  if (!prefix) return null;
  const { displayBase } = prefix;
  const directory = displayBase.startsWith("~/")
    ? path.resolve(homedir(), displayBase.slice(2))
    : path.resolve(cwd, displayBase);
  return { ...prefix, directory };
}

/**
 * One directory's file and folder names for the @ menu, under the typed
 * prefix, matched by name and ordered folders first. Names only: reading a
 * listed file still goes through /api/files and its roots. The cap counts
 * matches, so a long directory still answers what the segment narrows to.
 */
export async function listAtPath(cwd: string, raw: string): Promise<PathListingResponse> {
  const atPath = parseAtPath(cwd, raw);
  if (!atPath) return { entries: [], truncated: false };
  const { displayBase, directory, namePrefix } = atPath;
  const entries: FileIndexEntry[] = [];
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    if (isAlwaysHiddenEntry(dirent.name)) continue;
    // A link to a folder lists as a folder; a broken link not at all.
    const isDir = resolveDirentIsDirectory(dirent, path.join(directory, dirent.name));
    if (isDir === null) continue;
    entries.push({ path: `${displayBase}${dirent.name}`, isDir });
  }
  const matched = filterPathEntries(entries, displayBase, namePrefix);
  return matched.length > PATH_LISTING_LIMIT
    ? { entries: matched.slice(0, PATH_LISTING_LIMIT), truncated: true }
    : { entries: matched, truncated: false };
}
