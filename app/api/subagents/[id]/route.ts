import { jsonError } from "@/lib/api-route";
import { errorMessage, httpErrorStatus, refusal } from "@/lib/errors";
import { NextResponse } from "next/server";
import { abortSubagent, getSubagentRun, steerSubagent } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const run = await getSubagentRun(id);
    if (!run) return jsonError("Subagent not found", 404);
    return NextResponse.json({ run });
  } catch (error) {
    return jsonError(errorMessage(error), httpErrorStatus(error));
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const body = await req.json().catch(() => { throw refusal("Request body must be JSON", 400); }) as { action?: unknown; message?: unknown };
    if (!body || typeof body !== "object" || Array.isArray(body)) throw refusal("Request body must be a JSON object", 400);
    if (body.action === "steer") {
      if (typeof body.message !== "string" || !body.message.trim()) return jsonError("message required", 400);
      await steerSubagent(id, body.message);
    } else if (body.action === "abort") {
      await abortSubagent(id);
    } else {
      return jsonError("action must be steer or abort", 400);
    }
    return NextResponse.json({ ok: true, run: await getSubagentRun(id) });
  } catch (error) {
    return jsonError(errorMessage(error), httpErrorStatus(error));
  }
}
