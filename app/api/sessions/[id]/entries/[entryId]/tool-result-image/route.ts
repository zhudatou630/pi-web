import { isRecord } from "@/lib/model-config-validation";
import { jsonError } from "@/lib/api-route";
import { readSessionEntryById } from "@/lib/session-reader";
import { getRpcSession } from "@/lib/rpc-manager";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "@/lib/tool-result-images";

function readBase64Image(block: unknown): { data: string; mime: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  if (typeof block.data === "string" && typeof block.mimeType === "string") return { data: block.data, mime: block.mimeType };

  if (
    isRecord(block.source) &&
    block.source.type === "base64" &&
    typeof block.source.data === "string" &&
    typeof block.source.media_type === "string"
  ) {
    return { data: block.source.data, mime: block.source.media_type };
  }

  return null;
}

function decodeBoundedBase64(data: string): Uint8Array | null {
  // Reject malformed and obviously oversized payloads before allocating.
  if (
    data.length === 0 ||
    data.length > Math.ceil(MAX_TOOL_RESULT_IMAGE_BYTES * 4 / 3) + 4 ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  ) {
    return null;
  }

  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.length > MAX_TOOL_RESULT_IMAGE_BYTES) return null;
  return new Uint8Array(bytes);
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const blockIndexParam = new URL(req.url).searchParams.get("blockIndex");
  const blockIndex = blockIndexParam === null ? Number.NaN : Number(blockIndexParam);
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) return jsonError("Valid blockIndex is required", 400);

  try {
    const entry = await readSessionEntryById(id, entryId, getRpcSession(id));
    if (entry === null) return jsonError("Session not found", 404);
    // Serves deferred history images of tool results and user messages (original bytes).
    const message = entry?.type === "message" ? entry.message : undefined;
    if (!message || (message.role !== "toolResult" && message.role !== "user")) return jsonError("Message not found", 404);

    const content = message.content;
    const image = Array.isArray(content) ? readBase64Image(content[blockIndex]) : null;
    if (!image) return jsonError("Tool result image not found", 404);
    if (!TOOL_RESULT_IMAGE_MIMES.has(image.mime)) return jsonError("Unsupported image type", 415);

    const bytes = decodeBoundedBase64(image.data);
    if (!bytes) return jsonError("Invalid or oversized image data", 413);

    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new Response(body, {
      headers: {
        "Content-Type": image.mime,
        "Content-Length": String(bytes.byteLength),
        // Entry ids are unique and entries are append-only, so a URL's bytes never change.
        "Cache-Control": "private, max-age=31536000, immutable, no-transform",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return jsonError(String(error), 500);
  }
}
