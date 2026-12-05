"use client";

import { useSyncExternalStore } from "react";

// Mobile breakpoint shared with app/globals.css (max-width: 640px).
const MOBILE_QUERY = "(max-width: 640px)";

function subscribeMobile(cb: () => void): () => void {
  const query = typeof window !== "undefined" ? window.matchMedia?.(MOBILE_QUERY) : undefined;
  query?.addEventListener("change", cb);
  return () => query?.removeEventListener("change", cb);
}

const getMobileSnapshot = () => typeof window !== "undefined" && (window.matchMedia?.(MOBILE_QUERY).matches ?? false);

/**
 * Returns true when the viewport is at or below the mobile breakpoint.
 * SSR-safe: renders as desktop (false) on the server and first client paint,
 * then syncs to the real viewport after hydration.
 */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribeMobile, getMobileSnapshot, () => false);
}
