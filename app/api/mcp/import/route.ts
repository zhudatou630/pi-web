import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { guardJsonMutation, jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { parseMcpPaste } from "@/lib/mcp-import";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;

// Preview only: no project paths, persistent writes, or server connections.
export async function POST(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  if (!req.body) return jsonError("Expected a JSON body with text.", 400);
  let body: unknown;
  try { body = await parseJsonWithinLimit(req, MAX_BODY_BYTES); }
  catch (error) {
    if (error instanceof RequestBodyTooLargeError) return jsonError("Request body exceeds 256 KiB.", 413);
    if (error instanceof SyntaxError) return jsonError("Invalid JSON body.", 400);
    return jsonError("Could not read the request body.", 400);
  }
  if (typeof body !== "object" || body === null || !("text" in body) || typeof body.text !== "string") return jsonError("text must be a string.", 400);
  const result = await parseMcpPaste(body.text);
  return NextResponse.json(result, { status: "error" in result ? 400 : 200 });
}
