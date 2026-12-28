import { errorMessage } from "@/lib/errors";
import { findInvalidSamplingParams, isRecord } from "@/lib/model-config-validation";
import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createModelsConfigServices, resolveOptionalCwd } from "@/lib/model-config-services";
import { inheritedModelFields, inheritedProviderFields } from "@/lib/model-discovery-auth";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

const TEST_TIMEOUT_MS = 20_000;

function getAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ ok: false, error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) {
    return NextResponse.json(
      { ok: false, error: "Content-Type must be application/json" },
      { status: 415 },
    );
  }

  let tempDir: string | undefined;

  try {
    const body = await req.json() as { providerName?: unknown; provider?: unknown; model?: unknown; cwd?: unknown };
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return NextResponse.json({ ok: false, error: "providerName is required" }, { status: 400 });
    if (!isRecord(body.provider)) return NextResponse.json({ ok: false, error: "provider is required" }, { status: 400 });
    if (!isRecord(body.model)) return NextResponse.json({ ok: false, error: "model is required" }, { status: 400 });

    const modelId = typeof body.model.id === "string" ? body.model.id.trim() : "";
    if (!modelId) return NextResponse.json({ ok: false, error: "Model ID is required" }, { status: 400 });

    const invalidSampling = findInvalidSamplingParams({ [providerName]: { models: [{ ...body.model, id: modelId }] } });
    if (invalidSampling) {
      return NextResponse.json(
        { ok: false, error: `Invalid ${invalidSampling.field} for ${invalidSampling.model}` },
        { status: 400 },
      );
    }

    const resolvedCwd = await resolveOptionalCwd(
      typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : null,
    );
    if ("error" in resolvedCwd) return NextResponse.json({ ok: false, error: resolvedCwd.error }, { status: resolvedCwd.status });
    // The sandbox is isolated from real config on purpose, but it must still
    // inherit endpoint fields an extension supplies, otherwise every provider
    // that inherits its baseUrl from an extension fails validation here while
    // working in chat.
    const composed = (await createModelsConfigServices(resolvedCwd.cwd)).modelRuntime;
    const registered = composed.getRegisteredProviderConfig(providerName);
    const runtimeModel = composed.getModel(providerName, modelId);
    const provider = { ...body.provider, ...inheritedProviderFields(body.provider, registered) };

    tempDir = mkdtempSync(join(tmpdir(), "pi-web-model-test-"));
    const modelsPath = join(tempDir, "models.json");
    writeFileSync(modelsPath, JSON.stringify({
      providers: {
        [providerName]: {
          ...provider,
          models: [{
            ...body.model,
            ...inheritedModelFields(body.model, runtimeModel, provider),
            id: modelId,
          }],
        },
      },
    }, null, 2), "utf8");

    const modelRuntime = await ModelRuntime.create({ modelsPath });
    // Reuse the native provider already loaded by the composed services, not its saved models.json layer.
    const nativeProvider = composed.getRegisteredNativeProvider(providerName);
    if (nativeProvider) modelRuntime.registerNativeProvider(nativeProvider);
    const loadError = modelRuntime.getError();
    if (loadError) return NextResponse.json({ ok: false, error: loadError });

    const model = modelRuntime.getModel(providerName, modelId);
    if (!model) return NextResponse.json({ ok: false, error: `Model not found: ${providerName}/${modelId}` });

    // Request preparation resolves auth; the precheck must not execute a !command key too.
    if (!modelRuntime.getProviderAuthStatus(providerName).configured) return NextResponse.json({ ok: false, error: `No API key found for "${providerName}"` });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    let status: number | undefined;
    const startedAt = Date.now();

    try {
      const message = await modelRuntime.completeSimple(model, {
        messages: [{
          role: "user",
          content: "Reply with OK only.",
          timestamp: Date.now(),
        }],
      }, {
        maxTokens: 16,
        timeoutMs: TEST_TIMEOUT_MS,
        maxRetries: 0,
        // As in chat: "none" also drops the session headers some gateways require.
        cacheRetention: "short",
        // Use chat's runtime preparation, including gateway-specific session headers.
        sessionId: randomUUID(),
        signal: controller.signal,
        onResponse: (response) => { status = response.status; },
      });

      const latencyMs = Date.now() - startedAt;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return NextResponse.json({
          ok: false,
          error: message.errorMessage ?? (controller.signal.aborted ? "Test timed out" : "Model returned an error"),
          latencyMs,
          status,
        });
      }

      return NextResponse.json({
        ok: true,
        latencyMs,
        status,
        responseText: getAssistantText(message).slice(0, 300),
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
