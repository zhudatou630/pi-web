import { Buffer } from "node:buffer";
import { formatUserAgent } from "@earendil-works/pi-ai";
import { openaiImageSize } from "./image-generation";
import { buildOpenAIImagesBody } from "./image-generation-openai-images";
export { buildOpenAIImagesBody as buildCodexImageBody } from "./image-generation-openai-images";
import { postJsonBase64Image } from "./image-generation-response";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

export function codexImageSize(size?: string): string | undefined {
  return openaiImageSize(size);
}

export function resolveCodexImagesUrl(baseUrl: string | undefined, operation: "generations" | "edits"): string {
  const raw = baseUrl && baseUrl.trim() ? baseUrl.trim() : DEFAULT_CODEX_BASE_URL;
  const normalized = raw.replace(/\/+$/, "");
  if (normalized.endsWith("/codex/images/generations") || normalized.endsWith("/codex/images/edits")) {
    return `${normalized.slice(0, normalized.lastIndexOf("/"))}/${operation}`;
  }
  if (normalized.endsWith("/codex/images")) return `${normalized}/${operation}`;
  if (normalized.endsWith("/codex")) return `${normalized}/images/${operation}`;
  return `${normalized}/codex/images/${operation}`;
}

export function extractCodexAccountId(token: string): string {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Invalid token");
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      [JWT_CLAIM_PATH]?: { chatgpt_account_id?: unknown };
    };
    const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
    if (typeof accountId !== "string" || !accountId) throw new Error("No account ID in token");
    return accountId;
  } catch {
    throw new Error("Failed to extract accountId from token");
  }
}

export async function requestCodexImage(
  connection: { provider: string; model: string },
  ctx: {
    modelRegistry: {
      getProviderAuth(provider: string): Promise<{ auth: { baseUrl?: string; apiKey?: string } } | undefined>;
      getProvider(provider: string): { baseUrl?: string } | undefined;
    };
  },
  prompt: string,
  inputs: readonly { bytes: Buffer; mimeType: string }[],
  size: string | undefined,
  quality: string | undefined,
  signal?: AbortSignal,
): Promise<Buffer> {
  const auth = await ctx.modelRegistry.getProviderAuth(connection.provider);
  if (!auth?.auth.apiKey) throw new Error(`No credentials configured for image provider ${connection.provider}`);
  const token = auth.auth.apiKey;
  const accountId = extractCodexAccountId(token);
  const baseUrl = auth.auth.baseUrl ?? ctx.modelRegistry.getProvider(connection.provider)?.baseUrl;
  const editing = inputs.length > 0;
  const endpoint = resolveCodexImagesUrl(baseUrl, editing ? "edits" : "generations");
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    "chatgpt-account-id": accountId,
    originator: "pi",
    "User-Agent": formatUserAgent(),
    Accept: "application/json",
    "Content-Type": "application/json",
  });
  return postJsonBase64Image(endpoint, headers, buildOpenAIImagesBody(connection.model, prompt, inputs, size, quality), signal);
}
