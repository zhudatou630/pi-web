import { errorMessage } from "@/lib/errors";
import { isRecord } from "@/lib/model-config-validation";
import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getModelsConfigReadServices, resolveOptionalCwd } from "@/lib/model-config-services";
import { resolveModelDiscoveryAuth } from "@/lib/model-discovery-auth";
import { buildModelsListUrl, parseDiscoveredModels } from "@/lib/model-discovery";

export const dynamic = "force-dynamic";

const DISCOVERY_TIMEOUT_MS = 20_000;

function hasHeader(headers: Headers, name: string): boolean {
  return headers.has(name);
}

function buildHeaders(api: string, apiKey: string | undefined, configured: Record<string, string>): Headers {
  const headers = new Headers(configured);
  if (!hasHeader(headers, "accept")) headers.set("Accept", "application/json");
  if (!apiKey) return headers;

  if (api === "anthropic-messages") {
    if (!hasHeader(headers, "x-api-key")) headers.set("x-api-key", apiKey);
    if (!hasHeader(headers, "anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  } else if (api === "google-generative-ai") {
    if (!hasHeader(headers, "x-goog-api-key")) headers.set("x-goog-api-key", apiKey);
  } else if (!hasHeader(headers, "authorization")) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  return headers;
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as { providerName?: unknown; provider?: unknown; cwd?: unknown };
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return jsonError("providerName is required", 400);
    if (!isRecord(body.provider)) return jsonError("provider is required", 400);
    const resolvedCwd = await resolveOptionalCwd(
      typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : null,
    );
    if ("error" in resolvedCwd) return jsonError(resolvedCwd.error, resolvedCwd.status);

    const baseUrl = typeof body.provider.baseUrl === "string" ? body.provider.baseUrl.trim() : "";
    if (!baseUrl) return jsonError("Base URL is required", 400);
    const api = typeof body.provider.api === "string" && body.provider.api
      ? body.provider.api
      : "openai-completions";

    let endpoint: URL;
    try {
      endpoint = buildModelsListUrl(baseUrl, api);
    } catch {
      return jsonError("Base URL is invalid", 400);
    }

    // Composed runtime: an extension-provided endpoint is only visible there.
    const registered = (await getModelsConfigReadServices(resolvedCwd.cwd))
      .modelRuntime.getRegisteredProviderConfig(providerName);
    const auth = await resolveModelDiscoveryAuth(providerName, body.provider, registered);
    if (typeof body.provider.apiKey === "string" && body.provider.apiKey.trim() && !auth.apiKey) return jsonError(`No API key found for "${providerName}"`, 400);

    const response = await fetch(endpoint, {
      cache: "no-store",
      headers: buildHeaders(api, auth.apiKey, auth.headers),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    const responseText = await response.text();
    if (!response.ok) {
      return NextResponse.json({
        error: responseText.slice(0, 500) || `Upstream returned HTTP ${response.status}`,
        status: response.status,
      }, { status: 502 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(responseText);
    } catch {
      return jsonError("Upstream model list was not valid JSON", 502);
    }
    const models = parseDiscoveredModels(payload);
    if (models.length === 0) return jsonError("No models found in the upstream response", 502);

    return NextResponse.json({ models, endpoint: endpoint.toString() });
  } catch (error) {
    const message = errorMessage(error);
    const status = error instanceof DOMException && error.name === "TimeoutError" ? 504 : 500;
    return jsonError(message, status);
  }
}
