"use client";

import { useCallback, useEffect, useState } from "react";
import { requestJson } from "@/lib/fetch-json";
import { errorMessage } from "@/lib/errors";

export function useUpdateCheck<T>(url: string, cwd: string, keyOf: (update: T) => string) {
  const [statuses, setStatuses] = useState<Record<string, T>>({});
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { setStatuses({}); setError(null); }, [cwd]);

  const check = useCallback(async (keys: string[], target?: Record<string, unknown>) => {
    if (!keys.length) return;
    setError(null);
    setChecking((current) => new Set([...current, ...keys]));
    if (!target) setCheckingAll(true);
    try {
      const { updates } = await requestJson<{ updates?: T[] }>(url, "POST", { cwd, ...target });
      setStatuses((current) => ({ ...current, ...Object.fromEntries((updates ?? []).map((update) => [keyOf(update), update])) }));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setChecking((current) => { const next = new Set(current); for (const key of keys) next.delete(key); return next; });
      if (!target) setCheckingAll(false);
    }
  }, [cwd, keyOf, url]);

  return { statuses, setStatuses, checking, checkingAll, error, setError, check };
}
