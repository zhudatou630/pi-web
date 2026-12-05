"use client";

import { useSyncExternalStore } from "react";
import { getBrowserStorage, readStorage as readStorageFrom, writeStorage as writeStorageTo } from "./browser-storage";

export function readStorage(key: string): string | null {
  return readStorageFrom(getBrowserStorage(), key);
}

export function writeStorage(key: string, value: string | null): void {
  const storage = getBrowserStorage();
  if (!storage) return;
  if (value === null) {
    try { storage.removeItem(key); } catch { /* Browser preferences are best-effort. */ }
  } else {
    writeStorageTo(storage, key, value);
  }
}

export function createExternalStore<T>(read: () => T, serverSnapshot: T, onSubscribe?: () => void) {
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    onSubscribe?.();
    return () => { listeners.delete(listener); };
  };
  return {
    emit: () => listeners.forEach((listener) => listener()),
    useSnapshot: () => useSyncExternalStore(subscribe, read, () => serverSnapshot),
  };
}
