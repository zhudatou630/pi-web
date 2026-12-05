import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { readSessionEntryById } from "@/lib/session-reader";
import { getRpcSession } from "@/lib/rpc-manager";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const blockIndexParam = new URL(req.url).searchParams.get("blockIndex");
  const blockIndex = blockIndexParam === null ? Number.NaN : Number(blockIndexParam);
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) return jsonError("Valid blockIndex is required", 400);

  try {
    const entry = await readSessionEntryById(id, entryId, getRpcSession(id));
    if (entry === null) return jsonError("Session not found", 404);
    if (!entry || entry.type !== "message" || entry.message.role !== "assistant") return jsonError("Assistant message not found", 404);

    const block = entry.message.content[blockIndex];
    if (!block || block.type !== "thinking") return jsonError("Thinking block not found", 404);

    return NextResponse.json({ thinking: block.thinking });
  } catch (error) {
    return jsonError(String(error), 500);
  }
}
