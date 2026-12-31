"use client";

import { useCallback, useEffect, useState } from "react";
import { requestJson } from "@/lib/fetch-json";
import { errorMessage } from "@/lib/errors";

export function useUpdateCheck<T>(url: string, cwd: string, keyOf: (update: T) => string) {
  const [statuses, setStatuses] = useState<Record<string, T>>({});
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [failure, setFailure] = useState<{ key: string | null; message: string } | null>(null);
  const setError = useCallback((message: string | null, key: string | null = null) => {
    setFailure(message === null ? null : { key, message });
  }, []);

  useEffect(() => { setStatuses({}); setFailure(null); }, [cwd]);

  const check = useCallback(async (keys: string[], target?: Record<string, unknown>) => {
    if (!keys.length) return;
    setError(null);
    setChecking((current) => new Set([...current, ...keys]));
    if (!target) setCheckingAll(true);
    try {
      const { updates } = await requestJson<{ updates?: T[] }>(url, "POST", { cwd, ...target });
      setStatuses((current) => ({ ...current, ...Object.fromEntries((updates ?? []).map((update) => [keyOf(update), update])) }));
    } catch (error) {
      setError(errorMessage(error), target ? keys[0] : null);
    } finally {
      setChecking((current) => { const next = new Set(current); for (const key of keys) next.delete(key); return next; });
      if (!target) setCheckingAll(false);
    }
  }, [cwd, keyOf, setError, url]);

  return { statuses, setStatuses, checking, checkingAll, failure, error: failure?.message ?? null, setError, check };
}
