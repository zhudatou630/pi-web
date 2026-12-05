import { imageSettingsResponse } from "./response";
import { errorMessage } from "@/lib/errors";
import { guardJsonMutation, jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { ModelRuntime, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  ImageConfigError,
  writeImageGenerationSettings,
  writeImageProjectEnabled,
  type ImageSettingsPatch,
} from "@/lib/image-generation-config";
import { projectRootForRequest, ProjectRequestError } from "@/lib/project-feature-switch";

export const dynamic = "force-dynamic";

export const GET = withApiError(async (req: Request) => {
  return NextResponse.json(await imageSettingsResponse(undefined, new URL(req.url).searchParams.get("cwd")));
}, (error) => error instanceof ProjectRequestError ? error.status : 500);

export async function PUT(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;

  try {
    const body = await req.json() as {
      enabled?: unknown;
      default?: unknown;
      connections?: unknown;
      cwd?: unknown;
      projectEnabled?: unknown;
    };
    if (body.projectEnabled !== undefined) {
      if (typeof body.projectEnabled !== "boolean") return jsonError("projectEnabled must be a boolean", 400);
      const modelRuntime = await ModelRuntime.create();
      writeImageProjectEnabled(getAgentDir(), await projectRootForRequest(body.cwd), body.projectEnabled, {
        hasAuth: (provider) => modelRuntime.getProviderAuthStatus(provider).configured,
      });
      return NextResponse.json(await imageSettingsResponse(modelRuntime, body.cwd));
    }
    const patch: ImageSettingsPatch = {};
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") return jsonError("enabled must be a boolean", 400);
      patch.enabled = body.enabled;
    }
    if (body.default !== undefined) {
      if (typeof body.default !== "string" || !body.default.trim()) return jsonError("default must be a non-empty string", 400);
      patch.defaultConnection = body.default.trim();
    }
    if (body.connections !== undefined) {
      if (!body.connections || typeof body.connections !== "object" || Array.isArray(body.connections)) return jsonError("connections must be an object", 400);
      const connections: NonNullable<ImageSettingsPatch["connections"]> = {};
      for (const [id, value] of Object.entries(body.connections as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as { enabled?: unknown }).enabled !== "boolean") return jsonError(`connections.${id}.enabled must be a boolean`, 400);
        connections[id] = { enabled: (value as { enabled: boolean }).enabled };
      }
      patch.connections = connections;
    }
    const agentDir = getAgentDir();
    const modelRuntime = await ModelRuntime.create();
    writeImageGenerationSettings(patch, agentDir, {
      hasAuth: (provider) => modelRuntime.getProviderAuthStatus(provider).configured,
    });
    return NextResponse.json(await imageSettingsResponse(modelRuntime, body.cwd));
  } catch (error) {
    const message = errorMessage(error);
    return jsonError(message, error instanceof ImageConfigError ? 400 : error instanceof ProjectRequestError ? error.status : 500);
  }
}
