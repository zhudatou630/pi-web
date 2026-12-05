import { jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getTerminalCwd, killTerminal, resizeTerminal, writeTerminal } from "@/lib/terminal-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const cwd = getTerminalCwd(id);
  return cwd
    ? NextResponse.json({ id, cwd })
    : jsonError("Terminal expired or closed", 404);
}

export const POST = withApiError(async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const { id } = await params;
  const body = await req.json() as { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
  if (body.type === "input" && typeof body.data === "string" && body.data.length <= 64 * 1024) {
    return writeTerminal(id, body.data)
      ? NextResponse.json({ success: true })
      : jsonError("Terminal not found", 404);
  }
  if (body.type === "resize" && Number.isInteger(body.cols) && Number.isInteger(body.rows)
    && (body.cols as number) >= 2 && (body.cols as number) <= 1000
    && (body.rows as number) >= 1 && (body.rows as number) <= 1000) {
    return resizeTerminal(id, body.cols as number, Math.max(2, body.rows as number))
      ? NextResponse.json({ success: true })
      : jsonError("Terminal not found", 404);
  }
  return jsonError("Invalid terminal command", 400);
});

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  killTerminal(id);
  return NextResponse.json({ success: true });
}
