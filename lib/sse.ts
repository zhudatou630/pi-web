export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
};

export const UNBUFFERED_SSE_HEADERS = { ...SSE_HEADERS, "X-Accel-Buffering": "no" };

const encoder = new TextEncoder();

// Next bundles instrumentation and routes separately; both must see the same shutdown state.
const SSE_REGISTRY = Symbol.for("@calmabacus/pi-web/live-sse-streams/v1");
type SseRegistry = { streams: Set<() => void>; shuttingDown: boolean };
const host = globalThis as typeof globalThis & { [SSE_REGISTRY]?: SseRegistry };
const registry: SseRegistry = host[SSE_REGISTRY] ??= { streams: new Set(), shuttingDown: false };

export function closeAllSseStreams(): number {
  registry.shuttingDown = true;
  const count = registry.streams.size;
  for (const close of registry.streams) {
    try { close(); } catch { /* A disconnected client must not block shutdown. */ }
  }
  return count;
}

export function resetSseStreamShutdownForTests(): void {
  registry.shuttingDown = false;
}

type SseWriter = {
  signal: AbortSignal;
  isClosed: () => boolean;
  close: () => void;
  write: (frame: string) => void;
  send: (data: unknown, fields?: { event?: string; id?: number }) => void;
};

export function createSseStream(
  request: Request,
  start: (writer: SseWriter) => void | Promise<void>,
  options?: { highWaterMark: number },
): ReadableStream<Uint8Array> {
  const abort = new AbortController();
  const disconnect = () => abort.abort();
  let finish: (closeController: boolean) => void;
  const close = () => finish(true);
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      finish = (closeController) => {
        if (closed) return;
        closed = true;
        registry.streams.delete(close);
        request.signal.removeEventListener("abort", disconnect);
        abort.abort();
        if (closeController) controller.close();
      };
      if (registry.shuttingDown) return close();
      registry.streams.add(close);
      request.signal.addEventListener("abort", disconnect, { once: true });
      if (request.signal.aborted) disconnect();
      const write = (frame: string) => {
        if (closed) return;
        if (options && (controller.desiredSize ?? 0) <= 0) return close();
        try { controller.enqueue(encoder.encode(frame)); }
        catch { finish(false); }
      };
      try {
        await start({
          signal: abort.signal, isClosed: () => closed, close, write,
          send: (data, { event, id } = {}) => write(
            (id === undefined ? "" : `id: ${id}\n`) + (event ? `event: ${event}\n` : "") + `data: ${JSON.stringify(data)}\n\n`,
          ),
        });
      } catch (error) {
        if (!closed) {
          finish(false);
          controller.error(error);
        }
      }
    },
    cancel() { finish(false); },
  }, options && { ...options, size: (chunk) => chunk.byteLength });
}
