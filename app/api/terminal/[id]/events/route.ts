import { createSseStream, UNBUFFERED_SSE_HEADERS } from "@/lib/sse";
import { hasTerminal, subscribeTerminal, type TerminalEvent } from "@/lib/terminal-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!hasTerminal(id)) return new Response("Terminal not found", { status: 404 });
  const cursor = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("after");
  const after = cursor !== null && /^\d+$/.test(cursor) && Number.isSafeInteger(Number(cursor))
    ? Number(cursor) : undefined;

  const stream = createSseStream(req, ({ close, write, send, signal, isClosed }) => {
    const emit = (event: TerminalEvent) => {
      send(event, event.type === "output" ? { id: event.offset } : undefined);
      if (event.type === "exit" || event.type === "closed") close();
    };
    const subscription = subscribeTerminal(id, emit, after);
    if (!subscription) return close();
    const heartbeat = setInterval(() => send({}, { event: "heartbeat" }), 30_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      subscription.unsubscribe();
      close();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    write(":\n\n");
    emit(subscription.output);
    if (subscription.exited) emit({ type: "exit", exitCode: subscription.exitCode ?? 0 });
    if (!isClosed() && signal.aborted) cleanup();
  }, { highWaterMark: 256 * 1024 });
  return new Response(stream, { headers: UNBUFFERED_SSE_HEADERS });
}
