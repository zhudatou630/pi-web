import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getProjectTrustStatus } from "@/lib/project-trust";
import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { errorResponse, validateCwd } from "@/lib/subagent-route";
import {
  deleteSubagentProfile,
  listSubagentProfileSources,
  saveSubagentProfile,
  setSubagentProfileEnabled,
  setSubagentProjectAvailability,
  writeProjectAgents,
  type SubagentProfile,
  type SubagentWritableScope,
} from "@/lib/subagents";

export const dynamic = "force-dynamic";

function validateScope(scope: unknown): SubagentWritableScope {
  if (scope !== "global" && scope !== "workspace" && scope !== "project") {
    throw new Error("scope must be global, workspace, or project");
  }
  return scope;
}

export async function GET(req: Request) {
  try {
    const cwd = await validateCwd(new URL(req.url).searchParams.get("cwd"));
    return NextResponse.json({
      profiles: listSubagentProfileSources(cwd),
      projectResourcesLoaded: getProjectTrustStatus(cwd, getAgentDir()).trusted,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: unknown;
      scope?: unknown;
      profile?: Omit<SubagentProfile, "scope" | "filePath">;
    };
    const cwd = await validateCwd(body.cwd);
    const scope = validateScope(body.scope);
    if (!body.profile || typeof body.profile.name !== "string") return jsonError("profile required", 400);
    const profile = body.profile;
    const save = () => saveSubagentProfile(cwd, scope, profile);
    return NextResponse.json({ profile: scope === "global" ? save() : await writeProjectAgents(cwd, save) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; name?: unknown; enabled?: unknown; projectEnabled?: unknown };
    const cwd = await validateCwd(body.cwd);
    if (typeof body.name !== "string") return jsonError("name required", 400);
    // projectEnabled is the Project-page switch (available here?); enabled toggles the effective file.
    if (typeof body.projectEnabled === "boolean") {
      if (typeof body.enabled === "boolean") return jsonError("enabled and projectEnabled are mutually exclusive", 400);
      const { name, projectEnabled } = body;
      await writeProjectAgents(cwd, () => setSubagentProjectAvailability(cwd, name, projectEnabled));
      return NextResponse.json({ ok: true });
    }
    if (typeof body.enabled !== "boolean") return jsonError("enabled required", 400);
    setSubagentProfileEnabled(cwd, body.name, body.enabled);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; scope?: unknown; name?: unknown };
    const cwd = await validateCwd(body.cwd);
    const scope = validateScope(body.scope);
    if (typeof body.name !== "string") return jsonError("name required", 400);
    deleteSubagentProfile(cwd, scope, body.name);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
