import { guardApiRequest, guardJsonMutation, jsonError } from "@/lib/api-route";
import { createSseStream, SSE_HEADERS } from "@/lib/sse";
import { errorMessage } from "@/lib/errors";
import { NextResponse } from "next/server";
import { requireAllowedCwd } from "@/lib/file-access";
import { McpConfigError } from "@/lib/mcp-config-read";
import { pasteMcpRedirect, runMcpSignIn, signOutMcpServer, type McpSignInEvent } from "@/lib/mcp-sign-in";

export const dynamic = "force-dynamic";

// GET /api/mcp/sign-in?cwd=&name= — SSE: `pi mcp login <name>`. Closing the stream cancels it.
export async function GET(req: Request) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const params = new URL(req.url).searchParams;
  const cwd = params.get("cwd") || null;
  const name = params.get("name");
  if (!name) return jsonError("name required", 400);
  const cwdDenied = cwd ? await requireAllowedCwd(cwd) : null;
  if (cwdDenied) return cwdDenied;

  const stream = createSseStream(req, async ({ send, signal, close }) => {
    const emit = (event: McpSignInEvent) => { if (!signal.aborted) send(event); };
    try {
      await runMcpSignIn({ cwd, name, signal, emit });
    } catch (error) {
      emit({ type: "error", message: errorMessage(error) });
    } finally {
      close();
    }
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

// POST /api/mcp/sign-in { token, redirectUrl } — the address the browser was redirected to.
export async function POST(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const { token, redirectUrl } = await req.json() as { token?: unknown; redirectUrl?: unknown };
  if (typeof token !== "string" || typeof redirectUrl !== "string") return jsonError("token and redirectUrl required", 400);
  const result = pasteMcpRedirect(token, redirectUrl);
  if (result === "unknown") return jsonError("No sign-in is waiting for this address", 404);
  if (result === "invalid") return jsonError("invalid-redirect", 400);
  return NextResponse.json({ ok: true });
}

// DELETE /api/mcp/sign-in { cwd?, name } — `pi mcp logout <name>`: deletes the stored credentials.
export async function DELETE(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  try {
    const { cwd, name } = await req.json() as { cwd?: unknown; name?: unknown };
    const directory = typeof cwd === "string" && cwd ? cwd : null;
    if (typeof name !== "string") return jsonError("name required", 400);
    const cwdDenied = directory ? await requireAllowedCwd(directory) : null;
    if (cwdDenied) return cwdDenied;
    return NextResponse.json({ removed: await signOutMcpServer({ cwd: directory, name }) });
  } catch (error) {
    const status = error instanceof McpConfigError ? 400 : 500;
    return jsonError(errorMessage(error), status);
  }
}
