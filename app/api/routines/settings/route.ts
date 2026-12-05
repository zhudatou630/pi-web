import { guardJsonMutation, jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { RoutineStore } from "@/lib/routines";
import { projectRootForRequest, ProjectRequestError } from "@/lib/project-feature-switch";
import { routineErrorStatus } from "../request";

export const dynamic = "force-dynamic";

/** The global default for the routines tools; with a cwd, also that project's effective state. */
async function settingsResponse(store: RoutineStore, cwd: unknown) {
  const enabled = store.isToolsEnabled();
  if (cwd === null || cwd === undefined) return { enabled };
  return { enabled, project: store.projectState(await projectRootForRequest(cwd)) };
}

// GET /api/routines/settings[?cwd=] — the routines tools default (Settings › General), and the project's switch.
export const GET = withApiError(async (req: Request) => {
  return NextResponse.json(await settingsResponse(new RoutineStore(), new URL(req.url).searchParams.get("cwd")));
}, (error) => error instanceof ProjectRequestError ? error.status : routineErrorStatus(error));

// PUT /api/routines/settings  body: { enabled: boolean } | { cwd, projectEnabled: boolean }
export const PUT = withApiError(async (req: Request) => {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const body = await req.json() as { enabled?: unknown; cwd?: unknown; projectEnabled?: unknown } | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return jsonError("body must be an object", 400);
  const store = new RoutineStore();
  if (body.projectEnabled !== undefined) {
    if (typeof body.projectEnabled !== "boolean") return jsonError("projectEnabled must be a boolean", 400);
    await store.setProjectEnabled(await projectRootForRequest(body.cwd), body.projectEnabled);
    return NextResponse.json(await settingsResponse(store, body.cwd));
  }
  if (typeof body.enabled !== "boolean") return jsonError("enabled must be a boolean", 400);
  await store.setToolsEnabled(body.enabled);
  return NextResponse.json({ enabled: store.isToolsEnabled() });
}, (error) => error instanceof ProjectRequestError ? error.status : routineErrorStatus(error));
