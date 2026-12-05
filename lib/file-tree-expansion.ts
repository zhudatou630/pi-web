import { getBrowserStorage, writeStorage, type StorageLike } from "./browser-storage";

/**
 * Open folders of the file tree, remembered per cwd so switching projects and
 * back keeps them. A cwd without open folders is forgotten, and at most 20 cwds
 * are kept, least recently used dropped first. Storage is best effort: missing,
 * full or malformed storage reads as nothing open.
 */
export const FILE_TREE_EXPANSION_STORAGE_KEY = "pi-web:file-tree-expansion";
export const MAX_REMEMBERED_FILE_TREE_CWDS = 20;

type ExpansionEntry = { cwd: string; paths: string[] };

function isEntry(value: unknown): value is ExpansionEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<ExpansionEntry>;
  return typeof entry.cwd === "string" && Array.isArray(entry.paths)
    && entry.paths.every((path) => typeof path === "string");
}

function readEntries(storage: StorageLike | null | undefined): ExpansionEntry[] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(FILE_TREE_EXPANSION_STORAGE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter(isEntry) : [];
  } catch {
    return [];
  }
}

/** The folders open under cwd when it was last left, most recent first in storage. */
export function readExpandedPaths(cwd: string, storage: StorageLike | null | undefined = getBrowserStorage()): string[] {
  return readEntries(storage).find((entry) => entry.cwd === cwd)?.paths ?? [];
}

/** Records the open folders under cwd and makes cwd the most recently used; no open folders forgets it. */
export function rememberExpandedPaths(
  cwd: string,
  paths: readonly string[],
  storage: StorageLike | null | undefined = getBrowserStorage(),
): void {
  const others = readEntries(storage).filter((entry) => entry.cwd !== cwd);
  const entries = paths.length > 0 ? [{ cwd, paths: [...paths] }, ...others] : others;
  writeStorage(storage, FILE_TREE_EXPANSION_STORAGE_KEY, () => JSON.stringify(entries.slice(0, MAX_REMEMBERED_FILE_TREE_CWDS)));
}
