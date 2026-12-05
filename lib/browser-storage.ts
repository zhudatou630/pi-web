export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function getBrowserStorage(kind: "localStorage" | "sessionStorage" = "localStorage"): Storage | null {
  try { return typeof window === "undefined" ? null : window[kind]; }
  catch { return null; }
}

export function getLocalStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; }
  catch { return null; }
}

export function readStorage(storage: StorageLike | null | undefined, key: string): string | null {
  try { return storage?.getItem(key) ?? null; }
  catch { return null; }
}

/** Best-effort persistence, including serialization when passed a function. */
export function writeStorage(storage: StorageLike | null | undefined, key: string, value: string | (() => string)): boolean {
  if (!storage) return false;
  try { storage.setItem(key, typeof value === "function" ? value() : value); return true; }
  catch { return false; }
}
