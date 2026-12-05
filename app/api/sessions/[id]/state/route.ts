import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      const state = await rpc.send({ type: "get_state" }) as { systemPrompt?: string };
      if (new URL(req.url).searchParams.get("systemPrompt") === "0") delete state.systemPrompt;
      return NextResponse.json({ running: true, state });
    }

    if (!await resolveSessionPath(id)) return jsonError("Session not found", 404);
    return NextResponse.json({ running: false });
  } catch (error) {
    return jsonError(String(error), 500);
  }
}
