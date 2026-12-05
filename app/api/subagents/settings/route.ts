import { guardJsonMutation, jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import {
  MAX_SUBAGENT_MAX_CONCURRENT,
  readSubagentSettings,
  subagentProjectState,
  writeBuiltInSubagentsEnabled,
  writeProjectSubagentsEnabled,
  writeSubagentMaxConcurrent,
} from "@/lib/subagent-settings";
import { projectRootForRequest as projectRootFor, ProjectRequestError } from "@/lib/project-feature-switch";
import type { SubagentSettingsResponse } from "@/lib/api-types";

const statusForError = (error: unknown) => error instanceof ProjectRequestError ? error.status : 500;

export const dynamic = "force-dynamic";

async function respond(cwd: unknown) {
  const settings = readSubagentSettings();
  const body: SubagentSettingsResponse = { enabled: settings.builtInEnabled, maxConcurrent: settings.maxConcurrent };
  if (cwd !== null && cwd !== undefined) body.project = subagentProjectState(await projectRootFor(cwd));
  return NextResponse.json(body);
}

export const GET = withApiError(async (req: Request) => {
  return respond(new URL(req.url).searchParams.get("cwd"));
}, statusForError);

export const PUT = withApiError(async (req: Request) => {
  const denied = guardJsonMutation(req);
  if (denied) return denied;

  const body = await req.json() as { enabled?: unknown; maxConcurrent?: unknown; cwd?: unknown; projectEnabled?: unknown };
  if (body.enabled === undefined && body.maxConcurrent === undefined && body.projectEnabled === undefined) return jsonError("enabled, maxConcurrent, or projectEnabled is required", 400);
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return jsonError("enabled must be a boolean", 400);
  if (body.projectEnabled !== undefined && typeof body.projectEnabled !== "boolean") return jsonError("projectEnabled must be a boolean", 400);
  if (body.maxConcurrent !== undefined && (
    typeof body.maxConcurrent !== "number"
    || !Number.isInteger(body.maxConcurrent)
    || body.maxConcurrent < 1
    || body.maxConcurrent > MAX_SUBAGENT_MAX_CONCURRENT
  )) {
    return jsonError(`maxConcurrent must be an integer between 1 and ${MAX_SUBAGENT_MAX_CONCURRENT}`, 400);
  }
  if (body.projectEnabled !== undefined) {
    writeProjectSubagentsEnabled(await projectRootFor(body.cwd), body.projectEnabled);
  }
  if (body.enabled !== undefined) writeBuiltInSubagentsEnabled(body.enabled);
  if (body.maxConcurrent !== undefined) writeSubagentMaxConcurrent(body.maxConcurrent);
  return respond(body.cwd);
}, statusForError);
