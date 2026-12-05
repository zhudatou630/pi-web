import { errorMessage } from "@/lib/errors";
import { guardJsonMutation, jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readCodemodeState, writeGlobalCodemode, writeProjectCodemode } from "@/lib/codemode-settings";
import { requireAllowedCwd } from "@/lib/file-access";
import { getOverrideSyncTargets } from "@/lib/project-override-sync";
import { ProjectNotTrustedError } from "@/lib/project-resource-overrides";

export const dynamic = "force-dynamic";

async function checkedCwd(cwd: unknown) {
  if (cwd === undefined || cwd === null || cwd === "") return null;
  if (typeof cwd !== "string") return jsonError("cwd must be a string", 400);
  return await requireAllowedCwd(cwd) ?? cwd;
}

// GET /api/tools/codemode?cwd= — { enabled (global default), project? (effective in cwd) }
export const GET = withApiError(async (req: Request) => {
  const cwd = await checkedCwd(new URL(req.url).searchParams.get("cwd"));
  if (cwd instanceof Response) return cwd;
  return NextResponse.json(readCodemodeState(getAgentDir(), cwd));
}, (error) => error instanceof ProjectNotTrustedError ? 403 : 500);

// PUT /api/tools/codemode { enabled } — global default; { cwd, projectEnabled } — this project,
// written into every worktree checkout like project overrides (failures reported, not fatal).
export const PUT = withApiError(async (req: Request) => {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const body = await req.json() as { cwd?: unknown; enabled?: unknown; projectEnabled?: unknown };
  const cwd = await checkedCwd(body.cwd);
  if (cwd instanceof Response) return cwd;
  const agentDir = getAgentDir();
  const failures: { path: string; error: string }[] = [];
  if (body.projectEnabled !== undefined) {
    if (typeof body.projectEnabled !== "boolean") return jsonError("projectEnabled must be a boolean", 400);
    if (!cwd) return jsonError("cwd required", 400);
    const { dirs } = await getOverrideSyncTargets(cwd);
    await writeProjectCodemode(cwd, agentDir, body.projectEnabled);
    for (const dir of dirs.slice(1)) {
      try {
        await writeProjectCodemode(dir, agentDir, body.projectEnabled);
      } catch (error) {
        failures.push({ path: dir, error: errorMessage(error) });
      }
    }
  } else if (typeof body.enabled === "boolean") {
    await writeGlobalCodemode(agentDir, body.enabled);
  } else {
    return jsonError("enabled or projectEnabled must be a boolean", 400);
  }
  return NextResponse.json({ ...readCodemodeState(agentDir, cwd), failures });
}, (error) => error instanceof ProjectNotTrustedError ? 403 : 500);
