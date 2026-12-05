import { jsonError } from "@/lib/api-route";
import { createModelsConfigServices, resolveOptionalCwd } from "@/lib/model-config-services";
import { invalidateModelsCache } from "@/lib/models-cache";
import { removeStoredCredentialIfType } from "@/lib/provider-credential-store";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  const body = await req.json().catch(() => ({})) as { cwd?: string };
  const resolved = await resolveOptionalCwd(body.cwd ?? null);
  if ("error" in resolved) return jsonError(resolved.error, resolved.status);
  const services = await createModelsConfigServices(resolved.cwd);
  if (!services.modelRuntime.getProvider(provider)?.auth.oauth) return jsonError(`Unknown provider: ${provider}`, 400);
  const removal = await removeStoredCredentialIfType(provider, "oauth");
  if (removal.status === "type_mismatch") return jsonError(`${provider} is authenticated with an API key, not OAuth`, 409);
  invalidateModelsCache();
  return Response.json({ ok: true });
}
