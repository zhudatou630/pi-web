import { jsonError } from "@/lib/api-route";
import { createSseStream, SSE_HEADERS } from "@/lib/sse";
import { errorMessage } from "@/lib/errors";
import { randomUUID } from "node:crypto";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { createModelsConfigServices, resolveOptionalCwd } from "@/lib/model-config-services";
import { invalidateModelsCache } from "@/lib/models-cache";

export const dynamic = "force-dynamic";

// In-memory registry: loginToken -> resolve/reject for the manualCodeInput promise
declare global {
  var __piLoginCallbacks: Map<string, { resolve: (v: string) => void; reject: (e: Error) => void; allowEmpty?: boolean }> | undefined;
}

function getCallbackRegistry() {
  if (!globalThis.__piLoginCallbacks) globalThis.__piLoginCallbacks = new Map();
  return globalThis.__piLoginCallbacks;
}

// POST /api/auth/login/[provider] — frontend sends redirect URL or auth code
export async function POST(
  req: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  const { token, code } = (await req.json()) as { token?: string; code?: unknown };

  if (!token || typeof code !== "string") return jsonError("token and code required", 400);

  const registry = getCallbackRegistry();
  const callbacks = registry.get(token);
  if (!callbacks) return jsonError("No pending login for token", 404);
  // Verify token belongs to this provider (token format: "<provider>-<ts>-<random>")
  if (!token.startsWith(`${provider}-`)) return jsonError("Token does not match provider", 400);
  if (!callbacks.allowEmpty && !code.trim()) return jsonError("token and code required", 400);

  callbacks.resolve(code);
  registry.delete(token);
  return Response.json({ ok: true, provider });
}

// GET /api/auth/login/[provider] — SSE stream for OAuth flow
export async function GET(
  req: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;

  const stream = createSseStream(req, async ({ send, close, signal, isClosed }) => {
    const registry = getCallbackRegistry();
    const activeTokens = new Set<string>();
    let pendingManualRequest: { token: string; promise: Promise<string> } | undefined;

    const createClientInputRequest = (allowEmpty = false) => {
      if (isClosed() || signal.aborted) throw new Error("Login cancelled");
      // Unpredictable: this token authorizes a pending login, so a guessable one
      // would let an attacker who knows the provider and timing window complete it.
      const token = `${provider}-${randomUUID()}`;
      activeTokens.add(token);

      const promise = new Promise<string>((resolve, reject) => {
        registry.set(token, {
          allowEmpty,
          resolve: (value) => {
            activeTokens.delete(token);
            registry.delete(token);
            resolve(value);
          },
          reject: (error) => {
            activeTokens.delete(token);
            registry.delete(token);
            reject(error);
          },
        });
      });

      return { token, promise };
    };

    const getManualInputRequest = () => {
      if (!pendingManualRequest) {
        pendingManualRequest = createClientInputRequest();
        pendingManualRequest.promise
          .finally(() => {
            pendingManualRequest = undefined;
          })
          .catch(() => {});
      }
      return pendingManualRequest;
    };

    // Cleanup: remove pending token and abort any waiting promise
    const cleanup = () => {
      for (const token of activeTokens) {
        registry.get(token)?.reject(new Error("Login cancelled"));
        registry.delete(token);
      }
      activeTokens.clear();
    };

    // Also cancel on client disconnect
    signal.addEventListener("abort", cleanup);

    try {
      const resolved = await resolveOptionalCwd(new URL(req.url).searchParams.get("cwd"));
      if ("error" in resolved) throw new Error(resolved.error);
      const { modelRuntime, settingsManager } = await createModelsConfigServices(resolved.cwd);
      if (!modelRuntime.getProvider(provider)?.auth.oauth) throw new Error(`Unknown provider: ${provider}`);
      const loadError = settingsManager.drainErrors()[0];
      if (loadError) throw loadError.error;
      // Persist before login: an unwritable settings file must not produce a throwaway host ID.
      const deviceId = settingsManager.getOrCreateDeviceId();
      await settingsManager.flush();
      const writeError = settingsManager.drainErrors()[0];
      if (writeError) throw writeError.error;
      if (signal.aborted) throw new Error("Login cancelled");
      await modelRuntime.login(provider, "oauth", {
        prompt: async (prompt: AuthPrompt) => {
          const allowEmpty = prompt.type === "text";
          const request = prompt.type === "manual_code"
            ? getManualInputRequest()
            : createClientInputRequest(allowEmpty);
          if (prompt.type === "select") {
            send({
              type: "select_request",
              message: prompt.message,
              options: prompt.options,
              token: request.token,
            });
          } else {
            send({
              type: "prompt_request",
              message: prompt.message,
              placeholder: prompt.placeholder ?? null,
              allowEmpty,
              token: request.token,
            });
          }
          return request.promise;
        },
        notify: (event: AuthEvent) => {
          if (isClosed() || signal.aborted) return;
          if (event.type === "auth_url") {
            const request = getManualInputRequest();
            send({
              type: "auth",
              url: event.url,
              instructions: event.instructions ?? null,
              token: request.token,
            });
          } else if (event.type === "device_code") {
            send({
              type: "device_code",
              userCode: event.userCode,
              verificationUri: event.verificationUri,
              intervalSeconds: event.intervalSeconds ?? null,
              expiresInSeconds: event.expiresInSeconds ?? null,
            });
          } else if (event.type === "info") {
            // A provider notice that must stay readable through later steps (Google AI Ultra's terms).
            send({
              type: "info",
              message: event.message,
              links: (event.links ?? []).map((link) => ({ url: link.url, label: link.label ?? null })),
            });
          } else {
            send({ type: "progress", message: event.message });
          }
        },
        signal,
      }, { getDeviceId: () => deviceId });

      invalidateModelsCache();
      send({ type: "success" });
    } catch (err) {
      const msg = errorMessage(err);
      if (msg !== "Login cancelled") {
        send({ type: "error", message: msg });
      } else {
        send({ type: "cancelled" });
      }
    } finally {
      cleanup();
      signal.removeEventListener("abort", cleanup);
      close();
    }
  });
  return new Response(stream, { headers: SSE_HEADERS });
}
