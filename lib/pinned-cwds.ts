import { getBrowserStorage, readStorage, writeStorage, type StorageLike } from "./browser-storage";
export const PINNED_CWDS_STORAGE_KEY = "pi-web:pinned-cwds";

function readPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const path = item.trim();
    if (!path || paths.includes(path)) continue;
    paths.push(path);
  }
  return paths;
}

export function loadPinnedCwds(storage: StorageLike | null = getBrowserStorage()): string[] {
  try {
    const raw = readStorage(storage, PINNED_CWDS_STORAGE_KEY);
    if (!raw) return [];
    return readPaths(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

export function savePinnedCwds(
  paths: readonly string[],
  storage: StorageLike | null = getBrowserStorage(),
): void {
  writeStorage(storage, PINNED_CWDS_STORAGE_KEY, () => JSON.stringify(readPaths(paths)));
}
