import { errorMessage } from "@/lib/errors";
import { guardJsonMutation, jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { homedir } from "os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BUILTIN_EXTENSION_NAMES, BUILTIN_EXTENSION_PREFIX } from "@/lib/builtin-extensions";
import { requireAllowedCwd } from "@/lib/file-access";
import {
  MCP_EXPOSURES,
  McpConfigError,
  mcpProjectEntryKind,
  readMcpServerEntry,
  readMcpSettings,
  removeMcpOverride,
  removeMcpServer,
  saveMcpServer,
  updateMcpServer,
  type McpExposure,
  type McpScope,
} from "@/lib/mcp-config";
import { getOverrideSyncTargets, MCP_CONFIG } from "@/lib/project-override-sync";
import { ProjectNotTrustedError, setGlobalResourceEnabled } from "@/lib/project-resource-overrides";

const statusForError = (error: unknown) => error instanceof ProjectNotTrustedError ? 403 : error instanceof McpConfigError ? 400 : 500;

export const dynamic = "force-dynamic";

/**
 * Overrides of global servers are project settings, so like project overrides they go to every
 * worktree checkout (unless .pi/mcp.json is tracked). Failures are reported, not fatal.
 */
async function syncOverride(cwd: string, write: (dir: string) => Promise<void>): Promise<{ path: string; error: string }[]> {
  const failures: { path: string; error: string }[] = [];
  const { dirs } = await getOverrideSyncTargets(cwd, MCP_CONFIG);
  for (const dir of dirs.slice(1)) {
    try {
      await write(dir);
    } catch (error) {
      failures.push({ path: dir, error: errorMessage(error) });
    }
  }
  return failures;
}

/** Shared guard for writes; returns the parsed body or a response to send. */
async function readWrite(req: Request): Promise<Record<string, unknown> | NextResponse> {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const body = await req.json() as Record<string, unknown>;
  const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;
  const cwdDenied = cwd ? await requireAllowedCwd(cwd) : null;
  if (cwdDenied) return cwdDenied;
  if (body.scope !== undefined && body.scope !== "global" && body.scope !== "project") return jsonError("scope must be global or project", 400);
  if (body.scope === "project" && !cwd) return jsonError("cwd required", 400);
  return { ...body, cwd };
}

// GET /api/mcp?cwd=<path> — configured servers of the global and (with cwd) project mcp.json, secrets left out.
// GET /api/mcp?cwd=&scope=&name= — that entry as written, for "Edit JSON".
export const GET = withApiError(async (req: Request) => {
  const params = new URL(req.url).searchParams;
  const cwd = params.get("cwd");
  const scope = params.get("scope");
  const name = params.get("name");
  const cwdDenied = cwd ? await requireAllowedCwd(cwd) : null;
  if (cwdDenied) return cwdDenied;
  if (name !== null) {
    if (scope !== "global" && scope !== "project") return jsonError("scope must be global or project", 400);
    return NextResponse.json({ config: await readMcpServerEntry({ cwd, scope, name }) });
  }
  return NextResponse.json(await readMcpSettings(cwd));
}, statusForError);

// PUT /api/mcp { cwd?, scope, name, config, previousName? } — add or replace one server.
export const PUT = withApiError(async (req: Request) => {
  const body = await readWrite(req);
  if (body instanceof NextResponse) return body;
  if (typeof body.name !== "string" || !body.scope) return jsonError("scope and name required", 400);
  await saveMcpServer({
    cwd: body.cwd as string | null,
    scope: body.scope as McpScope,
    name: body.name,
    config: body.config,
    ...(typeof body.previousName === "string" ? { previousName: body.previousName } : {}),
  });
  return NextResponse.json(await readMcpSettings(body.cwd as string | null));
}, statusForError);

// PATCH /api/mcp { cwd?, scope, name, enabled?, exposure?, toolExposure?, override? } — the switches pi's /mcp manager
// changes, plus per-tool rules (`toolExposure: { tool: exposure | null }`, null deletes that key).
// `override: true` (project scope) writes a project override of the global server instead.
// PATCH /api/mcp { cwd?, builtin, enabled } — load a built-in extension globally (`-builtin:<name>`).
export const PATCH = withApiError(async (req: Request) => {
  const body = await readWrite(req);
  if (body instanceof NextResponse) return body;
  const cwd = body.cwd as string | null;
  if (body.builtin !== undefined) {
    if (!(BUILTIN_EXTENSION_NAMES as readonly unknown[]).includes(body.builtin) || typeof body.enabled !== "boolean") return jsonError("unknown built-in extension or missing enabled", 400);
    await setGlobalResourceEnabled(cwd ?? homedir(), getAgentDir(), {
      type: "extensions",
      path: `${BUILTIN_EXTENSION_PREFIX}${body.builtin}`,
    }, body.enabled);
    return NextResponse.json(await readMcpSettings(cwd));
  }
  if (typeof body.name !== "string" || !body.scope) return jsonError("scope and name required", 400);
  // null (with override) drops the project override's `enabled`, following global again.
  if (body.enabled !== undefined && typeof body.enabled !== "boolean" && !(body.enabled === null && body.override === true)) return jsonError("enabled must be boolean, or null with override", 400);
  if (body.exposure !== undefined && !(MCP_EXPOSURES as readonly unknown[]).includes(body.exposure)) return jsonError(`exposure must be one of ${MCP_EXPOSURES.join(", ")}`, 400);
  const toolExposure = body.toolExposure;
  if (toolExposure !== undefined && (
    typeof toolExposure !== "object" || toolExposure === null || Array.isArray(toolExposure)
    || Object.entries(toolExposure).some(([tool, exposure]) => !tool || (exposure !== null && !(MCP_EXPOSURES as readonly unknown[]).includes(exposure)))
  )) {
    return jsonError(`toolExposure values must be null or one of ${MCP_EXPOSURES.join(", ")}`, 400);
  }
  const update = {
    scope: body.scope as McpScope,
    name: body.name,
    ...(body.enabled !== undefined ? { enabled: body.enabled as boolean | null } : {}),
    ...(body.exposure !== undefined ? { exposure: body.exposure as McpExposure } : {}),
    ...(toolExposure !== undefined ? { toolExposure: toolExposure as Record<string, McpExposure | null> } : {}),
    ...(body.override === true ? { override: true } : {}),
  };
  await updateMcpServer({ cwd, ...update });
  const failures = update.override && cwd ? await syncOverride(cwd, async (dir) => {
    // A checkout that defines its own server of this name keeps it.
    if (mcpProjectEntryKind(dir, update.name) !== "server") await updateMcpServer({ cwd: dir, ...update });
  }) : [];
  return NextResponse.json({ ...(await readMcpSettings(cwd)), failures });
}, statusForError);

// DELETE /api/mcp { cwd?, scope, name } — stored OAuth credentials are kept, like `pi mcp remove`.
export const DELETE = withApiError(async (req: Request) => {
  const body = await readWrite(req);
  if (body instanceof NextResponse) return body;
  if (typeof body.name !== "string" || !body.scope) return jsonError("scope and name required", 400);
  const cwd = body.cwd as string | null;
  const name = body.name;
  const override = body.scope === "project" && cwd !== null && mcpProjectEntryKind(cwd, name) === "override";
  await removeMcpServer({ cwd, scope: body.scope as McpScope, name });
  const failures = override ? await syncOverride(cwd, (dir) => removeMcpOverride(dir, name)) : [];
  return NextResponse.json({ ...(await readMcpSettings(cwd)), failures });
}, statusForError);
