import { jsonError, withApiError } from "@/lib/api-route";
import { resolve } from "path";
import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { requireAllowedDirectory } from "@/lib/file-access";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getProjectTrustStatus, trustProject } from "@/lib/project-trust";
import { destroyRpcSessionsForCwd, hasBusyRpcSessionForCwd } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

async function validateCwd(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return jsonError("cwd required", 400);
  const cwd = resolve(value);
  const directory = await requireAllowedDirectory(cwd, { lexical: false, missing: ["Directory does not exist", 400], notDirectory: "cwd must be a directory" });
  return directory instanceof Response ? directory : { cwd };
}

export async function GET(req: Request) {
  const result = await validateCwd(new URL(req.url).searchParams.get("cwd"));
  if (result instanceof Response) return result;
  return NextResponse.json(getProjectTrustStatus(result.cwd, getAgentDir()));
}

export const POST = withApiError(async (req: Request) => {
  const body = await req.json() as { cwd?: unknown };
  const result = await validateCwd(body.cwd);
  if (result instanceof Response) return result;

  const agentDir = getAgentDir();
  const current = getProjectTrustStatus(result.cwd, agentDir);
  if (!current.requiresTrust && current.trusted) return jsonError("This project has no resources that require trust", 409);
  if (hasBusyRpcSessionForCwd(result.cwd)) return jsonError("Wait for the active session to finish before trusting this project", 409);

  const status = trustProject(result.cwd, agentDir);
  invalidateModelsCache();
  await destroyRpcSessionsForCwd(result.cwd);
  return NextResponse.json(status);
});
