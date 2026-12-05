"use client";

import { createExternalStore, readStorage, writeStorage } from "@/lib/client-storage";

// A scheme only swaps the --font-ui / --font-chat / --font-mono values in
// app/globals.css via html[data-font]. The pre-paint script in app/layout.tsx
// applies the same attribute from the same storage key.
// `system` is the default: anything not stored as another scheme (nothing yet,
// or the removed serif `claude`) reads as system.
export const FONT_SCHEMES = ["system", "sarasa", "wenkai"] as const;
export type FontScheme = (typeof FONT_SCHEMES)[number];

const STORAGE_KEY = "pi-font-scheme";
const store = createExternalStore<FontScheme>(() => {
  const stored = readStorage(STORAGE_KEY) as FontScheme;
  return FONT_SCHEMES.includes(stored) ? stored : "system";
}, "system");

function setFontScheme(scheme: FontScheme): void {
  const root = document.documentElement;
  // Sans is the bare stylesheet (Sarasa for prose); the others set html[data-font].
  if (scheme === "sarasa") delete root.dataset.font;
  else root.dataset.font = scheme;
  writeStorage(STORAGE_KEY, scheme);
  store.emit();
}

export function useFontScheme() {
  return { scheme: store.useSnapshot(), setFontScheme };
}
