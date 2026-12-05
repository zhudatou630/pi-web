"use client";

import { useSyncExternalStore } from "react";

export function readStorage(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

export function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { /* Browser preferences are best-effort. */ }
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
