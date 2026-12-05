import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { resolveSessionPath, buildSessionOutline, openSessionForRead } from "@/lib/session-reader";
import { getRpcSession } from "@/lib/rpc-manager";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const leafId = new URL(req.url).searchParams.get("leafId") ?? undefined;

  try {
    const rpc = getRpcSession(id);
    const liveRpc = rpc?.isAlive() ? rpc : undefined;
    const filePath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !filePath) return jsonError("Session not found", 404);

    const sm = liveRpc?.inner.sessionManager ?? openSessionForRead(filePath!);
    const items = buildSessionOutline(sm.getEntries() as never, leafId ?? sm.getLeafId());
    return NextResponse.json({ items });
  } catch (error) {
    return jsonError(String(error), 500);
  }
}
