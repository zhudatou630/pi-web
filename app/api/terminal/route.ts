import { jsonError, withApiError } from "@/lib/api-route";
import { stat } from "fs/promises";
import { resolve } from "path";
import { NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { createTerminal } from "@/lib/terminal-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = withApiError(async (req: Request) => {
  const body = await req.json() as { id?: unknown; cwd?: unknown; cols?: unknown; rows?: unknown };
  if (body.id !== undefined && (typeof body.id !== "string" || !/^[a-f0-9]{32}$/.test(body.id))) return jsonError("Invalid terminal id", 400);
  if (typeof body.cwd !== "string" || !body.cwd.trim()) return jsonError("cwd required", 400);
  const cwd = resolve(body.cwd);
  const info = await stat(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  // The project folder was deleted or moved outside Pi Web: the same refusal as /api/agent/new.
  if (!info) return NextResponse.json({ error: `Directory does not exist: ${cwd}`, reason: "cwd-missing", cwd }, { status: 400 });
  if (!info.isDirectory()) return jsonError("cwd must be a directory", 400);
  const roots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, roots)) return jsonError("Access denied", 403);
  const id = createTerminal(
    cwd,
    typeof body.cols === "number" ? body.cols : 80,
    typeof body.rows === "number" ? body.rows : 24,
    body.id as string | undefined,
  );
  return NextResponse.json({ id });
});
