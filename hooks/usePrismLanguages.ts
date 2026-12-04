"use client";

import { useEffect, useReducer } from "react";
import { loadPrismLanguages, prismLanguagesReady } from "@/lib/prism-languages";

export function usePrismLanguage(lang: string | undefined, enabled = true): boolean {
  return usePrismLanguages([lang], enabled);
}

export function usePrismLanguages(langs: readonly (string | undefined)[], enabled = true): boolean {
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const ready = prismLanguagesReady(langs);
  // Depend on the requested names, not the array identity or file order.
  const pending = enabled && !ready ? JSON.stringify([...new Set(langs.map((lang) => lang?.toLowerCase() ?? ""))].sort()) : "";
  useEffect(() => {
    if (!pending) return;
    let active = true;
    loadPrismLanguages(JSON.parse(pending)).then(
      () => { if (active) refresh(); },
      () => { /* Keep plain text; the next highlighter to mount retries. */ },
    );
    return () => { active = false; };
  }, [pending]);
  return ready;
}
