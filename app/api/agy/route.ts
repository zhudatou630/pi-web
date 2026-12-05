import { errorMessage } from "@/lib/errors";
import { readJsonMutation, jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { findAgyCli, isAgyEnabled, isAgyPackageInstalled, setAgyEnabled } from "@/lib/agy";
import { invalidateModelsCache } from "@/lib/models-cache";
import type { AgyStatusResponse } from "@/lib/api-types";

export const dynamic = "force-dynamic";

function status(): AgyStatusResponse {
  const agentDir = getAgentDir();
  // Global packages only: no project in scope here.
  const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  return { enabled: isAgyEnabled(agentDir), packageInstalled: isAgyPackageInstalled(settings), cliFound: findAgyCli(agentDir) !== null };
}

export async function GET() {
  return NextResponse.json(status());
}

export async function PUT(req: Request) {
  const body = await readJsonMutation(req, { invalidJson: "enabled must be a boolean", notObject: "enabled must be a boolean" });
  if (body instanceof Response) return body;
  if (typeof body.enabled !== "boolean") return jsonError("enabled must be a boolean", 400);
  try {
    setAgyEnabled(body.enabled);
  } catch (error) {
    return jsonError(errorMessage(error), 500);
  }
  // Model lists pick it up at once; open sessions on their next start.
  invalidateModelsCache();
  return NextResponse.json(status());
}
