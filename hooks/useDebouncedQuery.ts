import { useEffect, useState } from "react";

type Settled<T> = { url: string; data: T } | { url: string; failed: true };

/**
 * A debounced GET, one request per paused URL (null disables it). The answer is
 * tagged with its URL, so one arriving for a replaced URL is ignored, and the
 * request it replaces is aborted. `data`/`failed` describe the current URL only.
 */
export function useDebouncedQuery<T>(url: string | null, delayMs = 150) {
  const [settled, setSettled] = useState<Settled<T> | null>(null);

  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(url, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`request failed: ${res.status}`);
          return res.json() as Promise<T>;
        })
        .then((data) => setSettled({ url, data }))
        // A genuine failure settles as failed, so the caller does not stay on "loading".
        .catch(() => { if (!controller.signal.aborted) setSettled({ url, failed: true }); });
    }, delayMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, delayMs]);

  const current = settled !== null && settled.url === url ? settled : null;
  return {
    data: current && "data" in current ? current.data : null,
    failed: current !== null && "failed" in current,
    loading: url !== null && current === null,
  };
}
