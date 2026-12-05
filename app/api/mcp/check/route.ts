import { errorMessage } from "@/lib/errors";
import { guardJsonMutation, jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { requireAllowedCwd } from "@/lib/file-access";
import { checkMcpServers, McpConfigError } from "@/lib/mcp-config";

export const dynamic = "force-dynamic";

// POST /api/mcp/check { cwd?, name? } — like `pi mcp list --json`, for every enabled server or the
// one named. A POST because it starts the servers once.
export async function POST(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  try {
    const { cwd, name } = await req.json() as { cwd?: string; name?: unknown };
    const cwdDenied = cwd ? await requireAllowedCwd(cwd) : null;
    if (cwdDenied) return cwdDenied;
    if (name !== undefined && typeof name !== "string") return jsonError("name must be a string", 400);
    return NextResponse.json(await checkMcpServers(cwd || null, undefined, name));
  } catch (error) {
    const status = error instanceof McpConfigError ? 400 : 500;
    return jsonError(errorMessage(error), status);
  }
}
