import { createSilenceWatchdog } from "./sse-watchdog";
import type { AgentEventLike } from "./agent-event-wire";
import { ToolOutputDecoder } from "./tool-output-delta";

export interface AgentEventSourceLike {
  readonly readyState: number;
  onopen?: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: ((event: Event) => void) | null;
  close(): void;
}

export type AgentEventConnectionStatus = "ready_timeout" | "startup_error" | "closed";

export function buildAgentEventSourceUrl(sessionId: string): string {
  return `/api/agent/${encodeURIComponent(sessionId)}/events?outputDeltas=1`;
}

export class AgentEventConnectionError extends Error {
  constructor(public readonly status: AgentEventConnectionStatus, message?: string) {
    super(message ?? (
      status === "ready_timeout"
        ? "Timed out starting the agent session. Please try again."
        : "Failed to connect to the agent event stream. Please try again."
    ));
    this.name = "AgentEventConnectionError";
  }
}

type Attempt = {
  promise: Promise<void>;
  ready: boolean;
  succeed(): void;
  fail(error: AgentEventConnectionError): void;
};

type Connection = {
  sessionId: string;
  source: AgentEventSourceLike;
  attempt: Attempt;
  watchdog: ReturnType<typeof createSilenceWatchdog>;
};

export interface AgentEventConnectionOptions {
  createSource(sessionId: string): AgentEventSourceLike;
  onEvent(event: AgentEventLike): void;
  onOpen?(): void;
  onRetrying?(sessionId: string): void;
  shouldMaintain(sessionId: string): boolean;
  readinessTimeoutMs: number;
  reconnectDelayMs: number;
  staleAfterMs?: number;
  onUnexpectedError?(error: unknown): void;
}

const EVENT_SOURCE_OPEN = 1;

/** Owns the EventSource, agent-readiness handshake, and passive reconnect. */
export class AgentEventConnection {
  private current: Connection | null = null;
  private retry: { sessionId: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private retryGeneration = 0;
  private retryingSessionId: string | null = null;
  private endedSessionId: string | null = null;
  private epoch = 0;

  constructor(private readonly options: AgentEventConnectionOptions) {}

  close(): void {
    this.epoch += 1;
    this.stopRetrying();
    if (this.current) this.discard(this.current, new AgentEventConnectionError("closed"));
  }

  maintain(sessionId: string): void {
    if (this.endedSessionId === sessionId || !this.options.shouldMaintain(sessionId)) return;
    const retryGeneration = this.retryGeneration;
    void this.ensureConnected(sessionId).catch((error) => {
      if (retryGeneration !== this.retryGeneration) return;
      if (error instanceof AgentEventConnectionError) {
        if (error.status === "startup_error") this.stopRetrying();
        else this.scheduleRetry(sessionId);
      } else {
        this.options.onUnexpectedError?.(error);
      }
    });
  }

  reconnect(sessionId: string): Promise<void> {
    return this.ensureConnected(sessionId, true);
  }

  async ensureConnected(sessionId: string, force = false): Promise<void> {
    if (this.endedSessionId === sessionId) throw new AgentEventConnectionError("closed");
    const epoch = this.epoch;
    let forceOpen = force;
    while (true) {
      if (this.epoch !== epoch) throw new AgentEventConnectionError("closed");
      let connection = this.current;
      if (!connection || connection.sessionId !== sessionId || forceOpen) {
        forceOpen = false;
        connection = this.open(sessionId);
      } else if (
        connection.attempt.ready
        && connection.source.readyState === EVENT_SOURCE_OPEN
      ) {
        return;
      }

      try {
        await connection.attempt.promise;
      } catch (error) {
        if (this.epoch !== epoch) throw error;
        if (this.current !== connection && this.current?.sessionId === sessionId) continue;
        throw error;
      }
      if (this.epoch !== epoch) throw new AgentEventConnectionError("closed");
      if (this.current !== connection) {
        if (this.current?.sessionId === sessionId) continue;
        throw new AgentEventConnectionError("closed");
      }
      if (connection.source.readyState === EVENT_SOURCE_OPEN) return;

      // A once-ready EventSource may otherwise remain CONNECTING indefinitely.
      this.discard(connection, new AgentEventConnectionError("closed"));
    }
  }

  private open(sessionId: string): Connection {
    if (this.retryingSessionId && this.retryingSessionId !== sessionId) this.stopRetrying();
    if (this.current) this.discard(this.current, new AgentEventConnectionError("closed"));

    let source: AgentEventSourceLike;
    try {
      source = this.options.createSource(sessionId);
    } catch (error) {
      throw new AgentEventConnectionError(
        "closed",
        error instanceof Error ? error.message : String(error),
      );
    }

    let settled = false;
    let resolve!: () => void;
    let reject!: (error: AgentEventConnectionError) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const timeout = setTimeout(() => {
      this.fail(connection, new AgentEventConnectionError("ready_timeout"));
    }, this.options.readinessTimeoutMs);
    const attempt: Attempt = {
      promise,
      ready: false,
      succeed() {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      },
      fail(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      },
    };
    const watchdog = createSilenceWatchdog(() => {
      this.fail(connection, new AgentEventConnectionError("closed"));
    }, this.options.staleAfterMs);
    const connection: Connection = { sessionId, source, attempt, watchdog };
    this.current = connection;
    // One per connection, as on the server: a new stream starts with whole outputs again.
    const toolOutputs = new ToolOutputDecoder();

    source.onopen = () => {
      if (this.current !== connection) return;
      // Transport recovery precedes agent readiness, which can wait on a startup dialog.
      this.stopRetrying();
      this.options.onOpen?.();
    };
    source.onmessage = (message) => {
      if (this.current !== connection) return;
      if (attempt.ready) watchdog.touch();
      let event: AgentEventLike;
      try {
        event = JSON.parse(message.data) as AgentEventLike;
      } catch {
        return;
      }

      if (event.type === "session_ended" && event.sessionId === sessionId) {
        this.endedSessionId = sessionId;
        this.close();
        this.options.onEvent(event);
        return;
      }
      if (event.type === "heartbeat") return;
      if (event.type === "connected") {
        watchdog.touch();
        attempt.ready = true;
        attempt.succeed();
        this.stopRetrying();
      } else if (event.type === "startup_error") {
        const message = typeof event.errorMessage === "string" ? event.errorMessage : undefined;
        this.fail(connection, new AgentEventConnectionError("startup_error", message));
        return;
      }
      const decoded = toolOutputs.decode(event);
      if (decoded) this.options.onEvent(decoded);
    };
    source.onerror = () => {
      this.fail(connection, new AgentEventConnectionError("closed"));
    };

    return connection;
  }

  private fail(connection: Connection, error: AgentEventConnectionError): void {
    if (this.current !== connection) return;
    this.discard(connection, error);
    if (error.status === "startup_error") {
      this.stopRetrying();
    } else {
      this.scheduleRetry(connection.sessionId);
    }
  }

  private discard(connection: Connection, error: AgentEventConnectionError): void {
    connection.watchdog.stop();
    connection.attempt.fail(error);
    connection.source.close();
    if (this.current === connection) this.current = null;
  }

  private scheduleRetry(sessionId: string): void {
    if (this.endedSessionId === sessionId || !this.options.shouldMaintain(sessionId)) return;
    if (this.retry?.sessionId === sessionId) return;
    this.clearRetry();

    const timer = setTimeout(() => {
      if (this.retry?.timer !== timer) return;
      this.retry = null;
      this.maintain(sessionId);
    }, this.options.reconnectDelayMs);
    this.retry = { sessionId, timer };
    if (this.retryingSessionId !== sessionId) {
      this.retryingSessionId = sessionId;
      this.options.onRetrying?.(sessionId);
    }
  }

  private stopRetrying(): void {
    this.retryingSessionId = null;
    this.retryGeneration += 1;
    this.clearRetry();
  }

  private clearRetry(): void {
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
  }
}
