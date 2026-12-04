import { createHash } from "node:crypto";

export type TextEditBlockReason = "size" | "encoding" | "lineEndings" | "access";
export type TextEditInfo = { editable: true; sha256: string } | { editable: false; reason: TextEditBlockReason };
export const MAX_TEXT_EDIT_REQUEST_BYTES = 4 * 1024 * 1024;

export class TextEditError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function textEditBlock(bytes: Uint8Array): "encoding" | "lineEndings" | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "encoding";
  }
  if (text.includes("\0")) return "encoding";
  if (/\r(?!\n)/.test(text) || (text.includes("\r\n") && /(?<!\r)\n/.test(text))) return "lineEndings";
  return null;
}

export function textEditInfo(bytes: Uint8Array): TextEditInfo {
  const reason = textEditBlock(bytes);
  return reason ? { editable: false, reason } : { editable: true, sha256: sha256Hex(bytes) };
}

export function encodeEditedText(text: string, current: Uint8Array): Buffer {
  if (text.includes("\r")) throw new TextEditError(400, "Text must use LF line breaks");
  if (!text.isWellFormed() || text.includes("\0")) throw new TextEditError(400, "Text must be valid UTF-8 without NUL bytes");
  if (textEditBlock(current)) throw new TextEditError(409, "The file can no longer be edited here");
  const bom = current[0] === 0xef && current[1] === 0xbb && current[2] === 0xbf;
  const crlf = current.includes(0x0d);
  return Buffer.from((bom ? "\uFEFF" : "") + (crlf ? text.replace(/\n/g, "\r\n") : text), "utf8");
}
