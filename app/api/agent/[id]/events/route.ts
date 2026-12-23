import { UNBUFFERED_SSE_HEADERS } from "@/lib/sse";
import { createAgentEventStream } from "@/lib/agent-event-stream";
import { resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

// GET /api/agent/[id]/events - SSE stream of agent events.
// ?outputDeltas=1: a running tool's output comes as its changes (lib/tool-output-delta.ts).
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (req.signal.aborted) return new Response(null, { status: 204 });

  // Fast path: already-running session
  const session = getRpcSession(id);
  let sessionPromise;
  if (session?.isAlive() || session?.isExtensionShutdownRequested?.()) {
    sessionPromise = Promise.resolve(session);
  } else {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return new Response("Session not found", { status: 404 });
    if (req.signal.aborted) return new Response(null, { status: 204 });
    sessionPromise = startRpcSession(id, filePath, undefined).then((result) => result.session);
  }

  const stream = createAgentEventStream(req, id, sessionPromise, {
    outputDeltas: new URL(req.url).searchParams.get("outputDeltas") === "1",
  });

  return new Response(stream, { headers: UNBUFFERED_SSE_HEADERS });
}
