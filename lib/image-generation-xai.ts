import { type Buffer } from "node:buffer";
import { postJsonBase64Image } from "./image-generation-response";
import { xaiAspectRatio, type ImageConnectionView } from "./image-generation";

type XaiRuntimeContext = {
  modelRegistry: {
    getProviderAuth(provider: string): Promise<{ auth: { baseUrl?: string; apiKey?: string; headers?: Record<string, unknown> } } | undefined>;
    getProvider(provider: string): { baseUrl?: string } | undefined;
  };
};

async function connectionAuth(connection: ImageConnectionView, ctx: XaiRuntimeContext): Promise<{ baseUrl: string; headers: Record<string, string> }> {
  const auth = await ctx.modelRegistry.getProviderAuth(connection.provider);
  if (!auth) throw new Error(`No credentials configured for image provider ${connection.provider}`);
  const provider = ctx.modelRegistry.getProvider(connection.provider);
  const baseUrl = auth.auth.baseUrl ?? provider?.baseUrl;
  if (!baseUrl) throw new Error(`No base URL configured for image provider ${connection.provider}`);
  const headers = Object.fromEntries(Object.entries(auth.auth.headers ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (auth.auth.apiKey && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${auth.auth.apiKey}`;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), headers };
}

export async function requestXaiImage(
  connection: ImageConnectionView,
  ctx: XaiRuntimeContext,
  prompt: string,
  inputs: readonly { bytes: Buffer; mimeType: string }[],
  size: string | undefined,
  resolution: string | undefined,
  quality: string | undefined,
  signal?: AbortSignal,
): Promise<Buffer> {
  const auth = await connectionAuth(connection, ctx);
  const aspectRatio = xaiAspectRatio(size);
  const editing = inputs.length > 0;
  const fields: Record<string, unknown> = {
    model: connection.model,
    prompt,
    n: 1,
    response_format: "b64_json",
    ...(resolution ? { resolution } : {}),
    ...(quality ? { quality } : {}),
  };
  if (editing) {
    const images = inputs.map((input) => ({ url: `data:${input.mimeType};base64,${input.bytes.toString("base64")}`, type: "image_url" }));
    // xAI takes one source as `image` and several as `images`; the two are mutually exclusive.
    if (images.length === 1) fields.image = images[0];
    else fields.images = images;
    if (aspectRatio && aspectRatio !== "auto") fields.aspect_ratio = aspectRatio;
  } else if (aspectRatio) {
    fields.aspect_ratio = aspectRatio;
  }
  const headers = new Headers(auth.headers);
  headers.set("Accept", "application/json");
  headers.set("Content-Type", "application/json");
  const endpoint = `${auth.baseUrl}/images/${editing ? "edits" : "generations"}`;
  return postJsonBase64Image(endpoint, headers, fields, signal);
}
