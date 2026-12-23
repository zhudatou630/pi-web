import { jsonError } from "@/lib/api-route";
import { errorMessage, httpErrorStatus } from "@/lib/errors";
import { NextResponse } from "next/server";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { generateSessionTitle } from "@/lib/session-title";
import { evictRpcSessionIfDiskAhead, getRpcSession, renameRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  try {
    evictRpcSessionIfDiskAhead(id);
    const existing = getRpcSession(id);
    const filePath = existing?.sessionFile || (await resolveSessionPath(id));
    if (!existing?.isAlive() && !filePath) return jsonError("Session not found", 404);

    const { session } = existing?.isAlive()
      ? { session: existing }
      : await startRpcSession(id, filePath!, undefined);

    // globalThis keeps wrappers alive across dev hot reloads; older instances
    // may predate waitUntilReady(), but those have already completed startup.
    await session.waitUntilReady?.();
    const existingName = session.inner.sessionManager.getSessionName()?.trim();
    if (existingName) return NextResponse.json({ title: existingName, usage: null });
    const result = await generateSessionTitle(session.inner as unknown as AgentSession);

    if (!session.isAlive()) return jsonError("The session was closed while its title was being generated. Please try again.", 409);

    // The user may have named the session, here or in the CLI, while the model was working.
    const title = await renameRpcSession(id, session.sessionFile ?? filePath!, result.title, { onlyIfUnnamed: true });
    invalidateSessionListCache();
    return NextResponse.json({ title, usage: result.usage ?? null });
  } catch (error) {
    return jsonError(errorMessage(error), httpErrorStatus(error));
  }
}
