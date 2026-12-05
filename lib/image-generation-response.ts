import { Buffer } from "node:buffer";
import { getBase64DecodedByteLength } from "./image-attachments";

export const MAX_IMAGE_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_ERROR_BYTES = 64 * 1024;
export const IMAGE_REQUEST_TIMEOUT_MS = 180_000;
type ImageErrorFormat = "openai" | "google";

export async function readImageResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
  tooLargeMessage = "Image API response is too large",
): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new Error(tooLargeMessage);
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(tooLargeMessage);
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    signal?.throwIfAborted();
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(tooLargeMessage);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export function sanitizeImageError(value: string, maxLength: number, format?: ImageErrorFormat): string {
  if (format === "google") value = value.replace(/ya29\.[A-Za-z0-9._-]+/g, "ya29.[redacted]");
  value = value.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  if (format === "openai") value = value.replace(/sk-[A-Za-z0-9._-]+/g, "sk-[redacted]");
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, maxLength);
}

export function parseUpstreamImageError(raw: Buffer, format?: ImageErrorFormat): string | undefined {
  const text = raw.toString("utf8");
  try {
    const parsed = JSON.parse(text) as { error?: unknown; code?: unknown; message?: unknown };
    if (format !== "google" && typeof parsed.error === "string" && parsed.error.trim()) {
      const code = typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : undefined;
      return sanitizeImageError(code ? `${parsed.error.trim()} (${code})` : parsed.error.trim(), 600, format);
    }
    if (parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)) {
      const value = parsed.error as Record<string, unknown>;
      const parts = format === "google"
        ? [value.message, value.status, value.code].map((part) => typeof part === "string" || typeof part === "number" ? String(part).trim() : "").filter(Boolean)
        : [value.message, value.code, value.type].filter((part): part is string => typeof part === "string" && Boolean(part.trim()));
      if (parts.length) return sanitizeImageError(parts.join("; "), 600, format);
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) return sanitizeImageError(parsed.message.trim(), 600, format);
  } catch {
    // Fall through to a short raw preview.
  }
  const preview = sanitizeImageError(text, 400, format);
  return preview || undefined;
}

export function decodeBase64Image(encoded: string): Buffer {
  const length = getBase64DecodedByteLength(encoded);
  if (length === null) throw new Error("Image API returned invalid base64 image");
  if (length > 20 * 1024 * 1024) throw new Error("Generated image exceeds the 20MB limit");
  return Buffer.from(encoded, "base64");
}

export async function postJsonBase64Image(
  endpoint: string, headers: HeadersInit, body: Record<string, unknown>, signal?: AbortSignal, format?: ImageErrorFormat,
): Promise<Buffer> {
  const timeout = AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: requestSignal });
  if (!response.ok) {
    const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id");
    const raw = await readImageResponseBytes(response, MAX_IMAGE_ERROR_BYTES, requestSignal).catch(() => null);
    const detail = raw ? parseUpstreamImageError(raw, format) : undefined;
    throw new Error(`Image API returned HTTP ${response.status}${detail ? `: ${detail}` : ""}${requestId ? ` (request ${sanitizeImageError(requestId, 160, format)})` : ""}`);
  }
  const raw = await readImageResponseBytes(response, MAX_IMAGE_RESPONSE_BYTES, requestSignal);
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("Image API returned invalid JSON");
  }
  const encoded = (payload as { data?: Array<{ b64_json?: unknown }> })?.data?.[0]?.b64_json;
  if (typeof encoded !== "string") throw new Error("Image API returned no base64 image");
  return decodeBase64Image(encoded);
}
