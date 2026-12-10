import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { InvalidProviderEntryError, InvalidSamplingParamsError } from "@/lib/model-config-validation";
import { ModelsConfigReadError, readModelsConfigResult, writeModelsConfig } from "@/lib/models-config-store";

export const dynamic = "force-dynamic";

export async function GET() {
  const { config, error } = readModelsConfigResult();
  return NextResponse.json(error ? { ...config, error } : config);
}

export async function PUT(req: Request) {
  try {
    const body = await req.json() as Record<string, unknown>;
    writeModelsConfig(body);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof InvalidProviderEntryError || error instanceof InvalidSamplingParamsError) return jsonError(error.message, 400);
    if (error instanceof ModelsConfigReadError) return jsonError("Failed to read ~/.pi/agent/models.json", 409);
    return jsonError(String(error), 500);
  }
}
