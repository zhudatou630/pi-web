"use client";

import { useSyncExternalStore } from "react";
import { isKatexLoaded, mayContainMath, subscribeKatex } from "@/lib/markdown";

/** Turns true once KaTeX has loaded, for text that may hold a formula; other text never changes. */
export function useMathReady(markdown: string): boolean {
  const mayHaveMath = mayContainMath(markdown);
  const ready = () => mayHaveMath && isKatexLoaded();
  return useSyncExternalStore(subscribeKatex, ready, ready);
}
