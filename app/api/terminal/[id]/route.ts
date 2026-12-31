import { jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { applyTerminalCommand, getTerminalCwd, killTerminal } from "@/lib/terminal-manager";
import { TERMINAL_WRITER_ID, type TerminalCommand } from "@/lib/terminal-input-order";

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
  const invalid = () => jsonError("Invalid terminal command", 400);
  const { type, data, cols, rows, writerId, seq } = await req.json() ?? {};
  let command: TerminalCommand;
  if (type === "input" && typeof data === "string" && data.length <= 64 * 1024) {
    command = { type, data };
  } else if (type === "resize" && Number.isInteger(cols) && Number.isInteger(rows)
    && cols >= 2 && cols <= 1000 && rows >= 1 && rows <= 1000) {
    command = { type, cols, rows: Math.max(2, rows) };
  } else return invalid();

  // Older pages send one request at a time without sequencing fields.
  let order;
  if (writerId !== undefined || seq !== undefined) {
    if (typeof writerId !== "string" || !TERMINAL_WRITER_ID.test(writerId)
      || !Number.isSafeInteger(seq) || seq < 1) return invalid();
    order = { writerId, seq };
  }
  const written = await applyTerminalCommand(id, command, order);
  if (written === null) return jsonError("Terminal not found", 404);
  if (!written) return jsonError("Some terminal input was lost on the way, so what followed it was not typed. Reconnect to continue.", 409);
  return NextResponse.json({ success: true });
});

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  killTerminal(id);
  return NextResponse.json({ success: true });
}
