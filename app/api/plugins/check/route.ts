import { jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import type { PluginScope } from "@/lib/api-types";
import { requireAllowedCwd } from "@/lib/file-access";
import { checkPluginUpdates } from "@/lib/plugin-updates";

export const dynamic = "force-dynamic";

export const POST = withApiError(async (req: Request) => {
  const body = await req.json() as {
    cwd?: unknown;
    source?: unknown;
    scope?: unknown;
  };
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!cwd) return jsonError("cwd required", 400);
  const cwdDenied = await requireAllowedCwd(cwd);
  if (cwdDenied) return cwdDenied;

  const source = typeof body.source === "string" ? body.source : undefined;
  const scope = body.scope === "global" || body.scope === "project"
    ? body.scope as PluginScope
    : undefined;
  if ((source && !scope) || (!source && scope)) return jsonError("source and scope must be provided together", 400);

  const updates = await checkPluginUpdates(cwd, source && scope ? { source, scope } : undefined);
  if (source && scope && updates.length === 0) return jsonError("Configured package not found", 404);

  return NextResponse.json({ updates });
});
