import { type Buffer } from "node:buffer";
import { openaiImageSize } from "./image-generation";
import { postJsonBase64Image } from "./image-generation-response";

export function resolveOpenAIImagesUrl(baseUrl: string | undefined, operation: "generations" | "edits"): string {
  if (!baseUrl?.trim()) throw new Error("No base URL configured for this image connection");
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (normalized.endsWith("/images/generations") || normalized.endsWith("/images/edits")) {
    return `${normalized.slice(0, normalized.lastIndexOf("/"))}/${operation}`;
  }
  if (normalized.endsWith("/images")) return `${normalized}/${operation}`;
  return `${normalized}/images/${operation}`;
}

export function buildOpenAIImagesBody(
  model: string,
  prompt: string,
  inputs: readonly { bytes: Buffer; mimeType: string }[],
  size: string | undefined,
  quality: string | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = { prompt, model };
  const mappedSize = openaiImageSize(size);
  if (mappedSize) body.size = mappedSize;
  if (quality) body.quality = quality;
  if (inputs.length) body.images = inputs.map((input) => ({ image_url: `data:${input.mimeType};base64,${input.bytes.toString("base64")}` }));
  return body;
}

export async function requestOpenAIImagesImage(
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
  const baseUrl = auth.auth.baseUrl ?? ctx.modelRegistry.getProvider(connection.provider)?.baseUrl;
  const editing = inputs.length > 0;
  const endpoint = resolveOpenAIImagesUrl(baseUrl, editing ? "edits" : "generations");
  return postJsonBase64Image(endpoint, {
    Authorization: `Bearer ${auth.auth.apiKey}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  }, buildOpenAIImagesBody(connection.model, prompt, inputs, size, quality), signal, "openai");
}
