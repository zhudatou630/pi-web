"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@/lib/errors";
import { getJson, peekJson, type JsonReply } from "@/lib/settings-cache";

type Payload<T> = T & { error?: string };
type Validate<T> = (data: T) => boolean;

export function cachedData<T>(url: string, validate?: Validate<T>): T | null {
  const reply = peekJson<Payload<T>>(url);
  return reply?.ok && reply.data != null && !reply.data.error && (!validate || validate(reply.data)) ? reply.data : null;
}

export function unwrapResource<T>({ ok, status, data }: JsonReply<Payload<T>>, validate?: Validate<T>): T {
  if (!ok || data == null || data.error || (validate && !validate(data))) throw new Error(data?.error ?? `HTTP ${status}`);
  return data;
}

export function useCachedResource<T>(url: string, { validate, pollMs, formatError = errorMessage, loadingOnReload = false, onError }: {
  validate?: Validate<T>;
  pollMs?: (data: T) => number | undefined;
  formatError?: (error: unknown) => string;
  loadingOnReload?: boolean;
  onError?: (message: string) => void;
} = {}) {
  const [data, setData] = useState(() => cachedData<T>(url, validate));
  const [loading, setLoading] = useState(data === null || loadingOnReload);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<{ url: string; signal: AbortSignal } | null>(null);
  const reload = useCallback(async () => {
    const request = active.current;
    if (!request || request.url !== url || request.signal.aborted) return;
    const { signal } = request;
    if (loadingOnReload) setLoading(true);
    setError(null);
    try {
      // The GET is shared with prefetch and other pages; abort only this subscriber.
      const reply = await getJson<Payload<T>>(url);
      if (signal.aborted) return;
      const next = unwrapResource(reply, validate);
      setData(next);
      return next;
    } catch (cause) {
      if (signal.aborted) return;
      const message = formatError(cause);
      setError(message);
      onError?.(message);
      throw cause;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [formatError, loadingOnReload, onError, url, validate]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    active.current = { url, signal: controller.signal };
    const load = () => void reload().then((next) => {
      if (controller.signal.aborted || next === undefined) return;
      const delay = pollMs?.(next);
      if (delay) timer = setTimeout(load, delay);
    }).catch(() => {});
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pollMs, reload, url]);

  return { data, setData, loading, error, setError, reload };
}
