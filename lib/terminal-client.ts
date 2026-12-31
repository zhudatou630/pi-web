import type { TerminalCommand } from "./terminal-input-order";

const MAX_IN_FLIGHT = 3;
const MAX_CHUNK = 32 * 1024;

export async function terminalRequest(path: string, options?: RequestInit): Promise<{ id?: string; cwd?: string }> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(path, { ...options, signal });
  const data = await response.json().catch(() => {
    throw new Error(`Terminal request failed (HTTP ${response.status}): server returned an empty or invalid JSON response. Check the pi-web server log.`);
  });
  if (!data || typeof data !== "object") throw new Error(`Terminal request failed (HTTP ${response.status}): invalid JSON response. Check the pi-web server log.`);
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

// Other tabs' SSE streams can leave fewer than three HTTP/1.1 connections free.
function watchConnections(url: string) {
  let limit = MAX_IN_FLIGHT;
  let loweredAt = 0;
  let waits = 0;
  const observer = typeof PerformanceObserver === "undefined" ? null : new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
      if (!entry.name.endsWith(url) || entry.startTime < loweredAt) continue;
      // Opening a new connection after a pause isn't connection queuing.
      const waited = entry.requestStart - entry.fetchStart - (entry.connectEnd - entry.connectStart);
      waits = waited > 20 ? waits + 1 : 0;
      if (waits >= 3 && limit > 1) {
        limit--;
        loweredAt = performance.now();
        waits = 0;
      }
    }
  });
  observer?.observe({ type: "resource" });
  return {
    limit() {
      if (limit < MAX_IN_FLIGHT && performance.now() - loweredAt >= 60_000) {
        limit = MAX_IN_FLIGHT;
        waits = 0;
      }
      return limit;
    },
    stop: () => observer?.disconnect(),
  };
}

export function createTerminalWriter(id: string, onError: (error: Error) => void) {
  const url = `/api/terminal/${encodeURIComponent(id)}`;
  // randomUUID requires a secure context; LAN terminals may use plain HTTP.
  const writerId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const connections = watchConnections(url);
  const controller = new AbortController();
  const queue: TerminalCommand[] = [];
  let seq = 0;
  let inFlight = 0;
  let stopped = false;

  async function stop() {
    if (stopped) return;
    stopped = true;
    queue.length = 0;
    connections.stop();
    controller.abort();
  }

  function flush() {
    while (queue.length && inFlight < connections.limit()) {
      inFlight++;
      void terminalRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ ...queue.shift(), writerId, seq: ++seq }),
      }).then(() => {
        inFlight--;
        flush();
      }, (error: Error) => {
        if (stopped) return;
        // Delivery is ambiguous after a network error. Never replay shell input.
        stop();
        onError(error);
      });
    }
  }

  function enqueue(command: TerminalCommand) {
    if (stopped) return;
    if (!queue.length) queueMicrotask(flush);
    queue.push(command);
  }

  return {
    write(data: string) {
      if (stopped) return;
      for (let start = 0; start < data.length;) {
        let end = Math.min(start + MAX_CHUNK, data.length);
        const code = data.charCodeAt(end);
        if (code >= 0xdc00 && code <= 0xdfff) end--;
        const chunk = data.slice(start, end);
        const last = queue.at(-1);
        if (last?.type === "input" && last.data.length + chunk.length <= MAX_CHUNK) last.data += chunk;
        else enqueue({ type: "input", data: chunk });
        start = end;
      }
    },
    resize(cols: number, rows: number) {
      // A phone keyboard can briefly fit the panel to one row.
      enqueue({ type: "resize", cols: Math.max(2, cols), rows: Math.max(2, rows) });
    },
    stop,
  };
}
