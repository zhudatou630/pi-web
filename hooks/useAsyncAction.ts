"use client";

import { useCallback, useState } from "react";
import { errorMessage } from "@/lib/errors";

export function useAsyncAction<K = boolean>(setError: (message: string | null) => void, formatError = errorMessage) {
  const [busy, setBusy] = useState<K | null>(null);
  const run = useCallback(async (key: K, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (error) {
      setError(formatError(error));
    } finally {
      setBusy(null);
    }
  }, [formatError, setError]);
  return { busy, run };
}
