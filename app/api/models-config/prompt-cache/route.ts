import { jsonError, readJsonMutation, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { effectiveAnthropicCacheTtl, writeAnthropicCacheTtl } from "@/lib/prompt-cache-settings";

export const dynamic = "force-dynamic";

// GET /api/models-config/prompt-cache — the Anthropic cache TTL requests use now (Settings › Models).
export const GET = withApiError(() => {
  return NextResponse.json({ anthropicTtl: effectiveAnthropicCacheTtl() });
});

// PUT /api/models-config/prompt-cache  body: { anthropicTtl: "5m" | "1h" }
export const PUT = withApiError(async (req: Request) => {
  const body = await readJsonMutation(req, { invalidJson: 'anthropicTtl must be "5m" or "1h"', notObject: 'anthropicTtl must be "5m" or "1h"' });
  if (body instanceof Response) return body;
  const ttl = body.anthropicTtl;
  if (ttl !== "5m" && ttl !== "1h") return jsonError("anthropicTtl must be \"5m\" or \"1h\"", 400);
  writeAnthropicCacheTtl(ttl);
  return NextResponse.json({ anthropicTtl: effectiveAnthropicCacheTtl() });
});
