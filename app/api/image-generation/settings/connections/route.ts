import { imageSettingsResponse } from "../response";
import { guardJsonMutation, jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  ImageConfigError,
  isImageProviderConfigured,
  removeImageCustomConnection,
  renameImageConnection,
  upsertImageCustomConnection,
} from "@/lib/image-generation-config";

const statusForError = (error: unknown) => error instanceof ImageConfigError ? 400 : 500;

export const dynamic = "force-dynamic";

function textField(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim();
}

export const POST = withApiError(async (req: Request) => {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const body = await req.json() as { label?: unknown; provider?: unknown; model?: unknown };
  const label = textField(body.label);
  const provider = textField(body.provider);
  const model = textField(body.model);
  if (!label || !provider || !model) return jsonError("label, provider, and model are required", 400);
  const agentDir = getAgentDir();
  if (!isImageProviderConfigured(agentDir, provider)) return jsonError("provider must reference a provider configured in models.json", 400);
  upsertImageCustomConnection({ label, provider, model }, agentDir);
  return NextResponse.json(await imageSettingsResponse());
}, statusForError);

export const PUT = withApiError(async (req: Request) => {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const body = await req.json() as { id?: unknown; label?: unknown; provider?: unknown; model?: unknown };
  const id = textField(body.id);
  const label = textField(body.label);
  const provider = textField(body.provider);
  const model = textField(body.model);
  if (!id || !label) return jsonError("id and label are required", 400);
  if (provider || model) {
    if (!provider || !model) return jsonError("provider and model are required together", 400);
    const agentDir = getAgentDir();
    if (!isImageProviderConfigured(agentDir, provider)) return jsonError("provider must reference a provider configured in models.json", 400);
    upsertImageCustomConnection({ id, label, provider, model }, agentDir);
  } else {
    renameImageConnection(id, label, getAgentDir());
  }
  return NextResponse.json(await imageSettingsResponse());
}, statusForError);

export const DELETE = withApiError(async (req: Request) => {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  const body = await req.json() as { id?: unknown };
  const id = textField(body.id);
  if (!id) return jsonError("id is required", 400);
  removeImageCustomConnection(id, getAgentDir());
  return NextResponse.json(await imageSettingsResponse());
}, statusForError);
